// 내장 연결 실패 화면(CM-090)의 "다시 시도" 주소를 채웁니다. 주소는 capacitor.config.ts가 검사한 `scheme://host[:port]`입니다.
const PLACEHOLDER = "__CARE_APP_REMOTE_URL__";

export function renderOfflinePage(template: string, remoteUrl: string): string {
  if (!template.includes(PLACEHOLDER)) throw new Error(`연결 실패 화면 틀에 ${PLACEHOLDER}가 없습니다.`);
  return template.replaceAll(`href="${PLACEHOLDER}"`, `href="${remoteUrl}/"`);
}
