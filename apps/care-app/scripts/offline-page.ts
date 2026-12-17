// 내장 연결 실패 화면(CM-090)의 "다시 시도" 주소, 주 색, 임시 저장 기한을 채웁니다. 주소는 capacitor.config.ts가 검사한 `scheme://host[:port]`이고,
// 색은 packages/ui/tokens/theme.json의 primary 50(버튼 채움), 기한은 config/detection.yaml의 `retention.draft_hour`(#186)입니다.
const URL_PLACEHOLDER = "__CARE_APP_REMOTE_URL__";
const COLOR_PLACEHOLDER = "__CARE_APP_PRIMARY__";
const DRAFT_HOUR_PLACEHOLDER = "__CARE_APP_DRAFT_HOUR__";

export function renderOfflinePage(template: string, remoteUrl: string, primaryColor: string, draftHour: number): string {
  for (const placeholder of [URL_PLACEHOLDER, COLOR_PLACEHOLDER, DRAFT_HOUR_PLACEHOLDER]) {
    if (!template.includes(placeholder)) throw new Error(`연결 실패 화면 틀에 ${placeholder}가 없습니다.`);
  }
  if (!Number.isInteger(draftHour) || draftHour <= 0) throw new Error(`retention.draft_hour가 양의 정수가 아닙니다: ${draftHour}`);
  return template
    .replaceAll(`href="${URL_PLACEHOLDER}"`, `href="${remoteUrl}/"`)
    .replaceAll(COLOR_PLACEHOLDER, primaryColor)
    .replaceAll(DRAFT_HOUR_PLACEHOLDER, String(draftHour));
}
