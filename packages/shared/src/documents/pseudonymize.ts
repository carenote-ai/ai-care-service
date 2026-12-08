// LLM에 보내기 전에 등록된 이름을 가명으로 바꿉니다 (명세 04 F-VLOG-03, 개발 가이드 4 "LLM 프롬프트에는 실명 대신 가명").
// 중간발표 범위에서는 고정 문자열(`대상자A`, `지원사A`)로 바꾸는 이 함수 하나만 둡니다. #115가 가명 처리를 만들면 이 함수를 그것으로 바꿉니다(이슈 #152 선행 대신하기).

export interface NameAlias {
  name: string;
  alias: string;
}

/** 이름이 한 글자뿐이면 글 전체가 바뀔 수 있어 두 글자 이상만 바꿉니다. */
const MIN_NAME_LENGTH = 2;

/** 이름이 긴 것부터 바꿔, 다른 이름에 들어 있는 짧은 이름이 먼저 바뀌지 않게 합니다. */
function usable(aliases: readonly NameAlias[]): NameAlias[] {
  return aliases.filter((entry) => entry.name.trim().length >= MIN_NAME_LENGTH).sort((a, b) => b.name.length - a.name.length);
}

export function replaceNames(text: string, aliases: readonly NameAlias[]): string {
  let out = text;
  for (const { name, alias } of usable(aliases)) {
    out = out.split(name.trim()).join(alias);
  }
  return out;
}

/** 가명을 실명으로 되돌립니다(LLM 결과를 보여 줄 때). */
export function restoreNames(text: string, aliases: readonly NameAlias[]): string {
  let out = text;
  for (const { name, alias } of usable(aliases)) {
    out = out.split(alias).join(name.trim());
  }
  return out;
}

/** 바뀌지 않고 남은 이름이 있는지. 있으면 LLM에 보내지 않습니다. */
export function containsAnyName(text: string, aliases: readonly NameAlias[]): boolean {
  return usable(aliases).some(({ name }) => text.includes(name.trim()));
}

/** 선택한 대상자와 올린 생활지원사의 이름을 가명으로 바꿉니다. */
export function aliasesFor(input: { recipientName: string; careWorkerName: string }): NameAlias[] {
  return [
    { name: input.recipientName, alias: "대상자A" },
    { name: input.careWorkerName, alias: "지원사A" },
  ];
}

/**
 * 등록된 이름과 다른 이름이 문서에 적혀 있을 수 있습니다(다른 대상자의 문서를 잘못 올린 경우 등).
 * 기록지의 "대상자 성명"·"작성자" 칸 값은 등록 이름과 같든 다르든 가명으로 바꿉니다. 본문 속 다른 곳의 이름까지 찾지는 못합니다.
 */
export function maskLabeledNames(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const match = /^(\s*)(대상자 성명|작성자)([\s:]+)(\S.*)$/.exec(line);
      if (!match) {
        return line;
      }
      return `${match[1]}${match[2]}${match[3]}${match[2] === "작성자" ? "지원사A" : "대상자A"}`;
    })
    .join("\n");
}
