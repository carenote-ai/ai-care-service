// 앱 껍데기(Capacitor)와 PC 브라우저의 차이. 껍데기의 네이티브 기능은 #124가 만듭니다.

/** Capacitor 껍데기 안에서 도는지. #124 전에는 항상 false입니다. */
export function isNativeShell(): boolean {
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return cap?.isNativePlatform?.() === true;
}

/** 껍데기의 운영체제. 껍데기가 아니면(PC 브라우저) `null`입니다. */
export function nativePlatform(): "ANDROID" | "IOS" | null {
  if (!isNativeShell()) return null;
  const cap = (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor;
  const name = cap?.getPlatform?.();
  return name === "android" ? "ANDROID" : name === "ios" ? "IOS" : null;
}

/**
 * 갱신 토큰 전달 방식 (명세 F-AUTH-04, 부록 B 236번).
 * PC 브라우저는 읽을 수 없는 HttpOnly 쿠키(`COOKIE`), 껍데기는 응답 본문(`BODY`)으로 받아 기기 암호화 저장소에 둡니다.
 */
export function tokenDelivery(): "BODY" | "COOKIE" {
  return isNativeShell() ? "BODY" : "COOKIE";
}

/**
 * `CM-040` 권한 설정 화면이 필요한지. PC 브라우저는 이 화면을 건너뜁니다(명세 CM-040).
 * 껍데기의 권한 상태는 #124의 네이티브 기능으로 읽으므로 그 전에는 껍데기에서도 건너뜁니다.
 */
export function needsPermissionSetup(): boolean {
  return false;
}
