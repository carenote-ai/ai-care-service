import { RecipientDeviceMeResponse, RecipientDeviceRegistrationResponse, RecipientRegistrationQrPayload } from "@ai-care/contracts";
import { ApiError, createHttp, NetworkError, type Http, type HttpConfig } from "../api/client.js";
import type { RefreshTokenStore } from "../session/refreshTokenStore.js";

// 대상자 폰의 등록 상태와 토큰 (명세 02 F-AUTH-11, 05장 `RC-001`, 이슈 #169).
// 대상자 폰은 로그인 ID·비밀번호가 없고, QR로 한 번 등록하면 관리자가 끊을 때까지 같은 토큰을 씁니다(로그인 유지 30일 규칙 없음).
// 토큰은 기기 암호화 저장소(껍데기)나 개발용 저장소에 두고 로그·화면에 남기지 않습니다. 담당자 로그인 세션(`SessionManager`)과 따로 움직입니다.

/** 등록 전, 등록함, 관리자가 연결을 끊음(다시 등록이 필요합니다) */
export type PhoneStatus = "unregistered" | "registered" | "revoked";

/** 등록 실패 사유. 화면 문구는 `RC-001`이 고릅니다(05장 `RC-001`: 만료된 코드, 이미 쓴 코드, 서버 연결 실패). */
export type RegisterFailure = "EXPIRED" | "USED" | "NOT_RECIPIENT_QR" | "OTHER_SERVER" | "UNREACHABLE";

export class RegisterError extends Error {
  constructor(readonly reason: RegisterFailure) {
    super(reason);
    this.name = "RegisterError";
  }
}

export interface RecipientPhoneSessionOptions extends Pick<HttpConfig, "baseUrl" | "fetch" | "appVersion"> {
  store: RefreshTokenStore;
  /** 이 앱이 부르는 서버의 출처. QR의 서버 주소가 이것과 다르면 코드를 보내지 않습니다. 기본은 `baseUrl`의 출처입니다. */
  serverOrigin?: string;
}

function originOf(baseUrl: string): string {
  try {
    return new URL(baseUrl, window.location.origin).origin;
  } catch {
    return "";
  }
}

export class RecipientPhoneSession {
  private status: PhoneStatus;
  private readonly listeners = new Set<() => void>();
  private readonly anon: Http;
  private readonly authed: Http;
  private readonly serverOrigin: string;

  constructor(private readonly options: RecipientPhoneSessionOptions) {
    const config: HttpConfig = { baseUrl: options.baseUrl, fetch: options.fetch, appVersion: options.appVersion };
    this.status = options.store.get() ? "registered" : "unregistered";
    this.serverOrigin = options.serverOrigin ?? originOf(options.baseUrl);
    this.anon = createHttp(config);
    // 끊긴 폰의 401 `DEVICE_TOKEN_REVOKED`는 갱신할 수 없습니다. 토큰을 지우고 `RC-001`로 돌아가게 합니다.
    this.authed = createHttp(config, {
      getAccessToken: () => options.store.get(),
      refreshAccessToken: async () => false,
      handleSessionLost: () => this.markRevoked(),
    });
  }

  getStatus = (): PhoneStatus => this.status;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** 푸시 토큰 등록처럼 대상자 폰 토큰으로 부르는 API가 씁니다. 401이면 연결이 끊긴 것으로 봅니다. */
  get http(): Http {
    return this.authed;
  }

  getToken(): string | null {
    return this.options.store.get();
  }

  private set(status: PhoneStatus) {
    if (this.status === status) return;
    this.status = status;
    this.listeners.forEach((listener) => listener());
  }

  /** 서버가 이 폰의 토큰을 거부했을 때: 토큰을 지우고 "다시 등록이 필요합니다" 상태로 바꿉니다. */
  markRevoked(): void {
    this.options.store.clear();
    this.set("revoked");
  }

  /**
   * QR에서 읽은 글자로 등록합니다. QR이 대상자 폰 등록용이 아니거나 다른 서버의 것이면 코드를 보내지 않습니다.
   * 성공하면 토큰을 저장하고 `registered`가 됩니다.
   */
  async register(qrText: string, fcmToken: string | null = null): Promise<void> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(qrText);
    } catch {
      throw new RegisterError("NOT_RECIPIENT_QR");
    }
    const payload = RecipientRegistrationQrPayload.safeParse(parsedJson);
    if (!payload.success) throw new RegisterError("NOT_RECIPIENT_QR");
    // 다른 서버가 낸 QR로는 등록하지 않습니다(코드와 토큰을 엉뚱한 서버와 주고받지 않게).
    if (payload.data.serverUrl !== this.serverOrigin) throw new RegisterError("OTHER_SERVER");
    try {
      const data = await this.anon.request<unknown>("POST", "/recipient-devices", {
        body: { code: payload.data.code, fcmToken, appVersion: this.options.appVersion },
      });
      const parsed = RecipientDeviceRegistrationResponse.safeParse(data);
      if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
      this.options.store.set(parsed.data.recipientDeviceToken);
      this.set("registered");
    } catch (error) {
      if (error instanceof ApiError && error.code === "REGISTRATION_CODE_USED") throw new RegisterError("USED");
      if (error instanceof ApiError && error.code === "REGISTRATION_CODE_EXPIRED") throw new RegisterError("EXPIRED");
      throw new RegisterError("UNREACHABLE");
    }
  }

  /**
   * `GET /recipient-devices/me`로 등록이 살아 있는지 확인합니다. 끊겼으면 `revoked`가 됩니다.
   * 서버에 닿지 못하면 상태를 바꾸지 않고 `false`를 돌려줍니다(연결이 없다고 등록을 지우지 않음).
   */
  async check(): Promise<boolean> {
    return (await this.fetchMe()) !== null;
  }

  /**
   * `GET /recipient-devices/me`의 `data`를 읽습니다(진행 중인 도움 요청 `helpRequest`, 답 없는 본인 확인 `selfCheck` 포함, #170).
   * 끊겼으면(401) `revoked`가 되고, 서버에 닿지 못하거나 형식이 맞지 않으면 상태를 바꾸지 않고 `null`입니다.
   */
  async fetchMe(): Promise<RecipientDeviceMeResponse | null> {
    if (this.status !== "registered") return null;
    try {
      const data = await this.authed.request<unknown>("GET", "/recipient-devices/me");
      const parsed = RecipientDeviceMeResponse.safeParse(data);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
}
