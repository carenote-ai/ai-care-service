/** 클래스 이름을 이어 붙입니다. 빈 값은 뺍니다. */
export function cx(...names: Array<string | false | null | undefined>): string {
  return names.filter(Boolean).join(" ");
}
