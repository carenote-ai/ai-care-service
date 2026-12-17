// 내장 연결 실패 화면(CM-090)의 "다시 시도" 주소와 주 색을 채웁니다. 주소는 capacitor.config.ts가 검사한 `scheme://host[:port]`이고,
// 색은 packages/ui/tokens/theme.json의 primary 50(버튼 채움)입니다.
const URL_PLACEHOLDER = "__CARE_APP_REMOTE_URL__";
const COLOR_PLACEHOLDER = "__CARE_APP_PRIMARY__";

export function renderOfflinePage(template: string, remoteUrl: string, primaryColor: string): string {
  for (const placeholder of [URL_PLACEHOLDER, COLOR_PLACEHOLDER]) {
    if (!template.includes(placeholder)) throw new Error(`연결 실패 화면 틀에 ${placeholder}가 없습니다.`);
  }
  return template
    .replaceAll(`href="${URL_PLACEHOLDER}"`, `href="${remoteUrl}/"`)
    .replaceAll(COLOR_PLACEHOLDER, primaryColor);
}
