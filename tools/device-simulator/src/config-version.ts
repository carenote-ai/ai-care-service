import type { ApiClient } from "./api.js";
import { DEFAULT_CONFIG_VERSION } from "./defaults.js";

// 이벤트에 실을 설정 버전 정하기 (#95). 서버는 지금·직전 설정 버전으로만 낙상 점수를 다시 계산하고,
// 그 밖의 버전은 점수 불일치(`CONFIG_VERSION_UNKNOWN`)로 봅니다(03 F-DET-03 5번). 감지 앱처럼 서버에서 받은 버전을 싣습니다.

export interface ConfigVersionChoice {
  configVersion: string;
  source: "OPTION" | "SERVER" | "FALLBACK";
}

/**
 * `--config-version`이 있으면 그 값, 없으면 `GET /devices/{deviceId}/config`의 `configVersion`.
 * 서버에서 받지 못하면(옛 서버, 네트워크 오류) `DEFAULT_CONFIG_VERSION`을 싣고 경고 줄을 남깁니다. 시연을 멈추지 않으려는 것입니다.
 */
export async function chooseConfigVersion(
  api: Pick<ApiClient, "getDeviceConfig">,
  option: string | undefined,
  log: (line: string) => void,
): Promise<ConfigVersionChoice> {
  if (option !== undefined && option.length > 0) {
    return { configVersion: option, source: "OPTION" };
  }
  try {
    const result = await api.getDeviceConfig();
    if (result.isOk && result.configVersion) {
      log(`서버 설정 버전 ${result.configVersion}을 이벤트에 싣습니다`);
      return { configVersion: result.configVersion, source: "SERVER" };
    }
    log(`서버에서 설정 버전을 받지 못했습니다 (HTTP ${result.status}${result.errorCode ? `, ${result.errorCode}` : ""}). ${DEFAULT_CONFIG_VERSION}을 실어 낙상은 점수 불일치가 됩니다`);
  } catch (error) {
    log(`서버에서 설정 버전을 받지 못했습니다 (${error instanceof Error ? error.name : "UNKNOWN"}). ${DEFAULT_CONFIG_VERSION}을 실어 낙상은 점수 불일치가 됩니다`);
  }
  return { configVersion: DEFAULT_CONFIG_VERSION, source: "FALLBACK" };
}
