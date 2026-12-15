// LLM에 보내기 전에 개인정보를 가명·자리표로 바꿉니다 (명세 04 F-RPT-02 3번, 개발 가이드 4 "LLM 프롬프트에는 실명 대신 가명").
// 문서 추출(#152)·일일 리포트(#115)가 쓰고, 보고서 색인(#165)·챗봇(#167)도 이 파일의 함수를 씁니다. 같은 일을 하는 함수를 따로 만들지 않습니다.
//  - 등록된 이름(대상자, 생활지원사, 배정 담당자, 보호자) → `대상자A`·`지원사A` 같은 가명
//  - 글 속 전화번호·주민등록번호·생년월일·주소 → `[전화번호1]` 같은 자리표

export interface NameAlias {
  name: string;
  alias: string;
}

/** 이름이 한 글자뿐이면 글 전체가 바뀔 수 있어 두 글자 이상만 바꿉니다. */
const MIN_NAME_LENGTH = 2;
/** PDF에서 뽑은 글은 이름 사이에 공백·줄바꿈이 낄 수 있습니다. 두 글자 이름은 다른 낱말과 겹치기 쉬워 붙어 있을 때만 찾습니다. */
const MIN_SPACED_NAME_LENGTH = 3;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const compact = (name: string): string => name.replace(/\s+/g, "");

/** 이름이 긴 것부터 찾아, 다른 이름에 들어 있는 짧은 이름이 먼저 바뀌지 않게 합니다. */
function usable(aliases: readonly NameAlias[]): NameAlias[] {
  return aliases.filter((entry) => compact(entry.name).length >= MIN_NAME_LENGTH).sort((a, b) => compact(b.name).length - compact(a.name).length);
}

function namePattern(name: string): string {
  const chars = [...compact(name)].map(escapeRegExp);
  return chars.join(chars.length >= MIN_SPACED_NAME_LENGTH || /\s/.test(name.trim()) ? "\\s*" : "");
}

function namesRegExp(aliases: readonly NameAlias[]): RegExp | null {
  const names = usable(aliases);
  return names.length === 0 ? null : new RegExp(names.map((entry) => namePattern(entry.name)).join("|"), "g");
}

/** 한 번에 훑어 바꿉니다. 차례로 바꾸면 앞에서 넣은 가명 속 글자가 뒤의 이름과 겹쳐 다시 바뀔 수 있습니다. */
export function replaceNames(text: string, aliases: readonly NameAlias[]): string {
  const pattern = namesRegExp(aliases);
  if (!pattern) {
    return text;
  }
  const byName = new Map(usable(aliases).map((entry) => [compact(entry.name), entry.alias]));
  return text.replace(pattern, (found) => byName.get(compact(found)) ?? found);
}

/** 가명을 실명으로 되돌립니다(LLM 결과를 저장할 때). 되돌린 실명 속 글자가 다른 가명과 겹쳐도 다시 바뀌지 않게 한 번에 훑습니다. */
export function restoreNames(text: string, aliases: readonly NameAlias[]): string {
  const entries = usable(aliases);
  if (entries.length === 0) {
    return text;
  }
  const byAlias = new Map(entries.map((entry) => [entry.alias, entry.name.trim()]));
  const pattern = new RegExp([...byAlias.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|"), "g");
  return text.replace(pattern, (found) => byAlias.get(found) ?? found);
}

/** 바뀌지 않고 남은 이름이 있는지. 있으면 LLM에 보내지 않습니다. */
export function containsAnyName(text: string, aliases: readonly NameAlias[]): boolean {
  return namesRegExp(aliases)?.test(text) ?? false;
}

/** 0 → A, 25 → Z, 26 → AA. 사람이 많아도 같은 가명을 두 사람에게 주지 않습니다. */
function letters(index: number): string {
  return index < 26 ? String.fromCharCode(65 + index) : `${letters(Math.floor(index / 26) - 1)}${letters(index % 26)}`;
}

export interface RelatedNames {
  recipientName: string;
  /** 기록을 쓴 생활지원사 */
  careWorkerNames: readonly string[];
  /** 이 대상자에게 배정된 담당자 */
  staffNames?: readonly string[];
  guardianNames?: readonly string[];
}

/** 이름마다 가명 하나. 같은 이름이 여러 역할에 있으면 앞의 것(대상자 → 생활지원사 → 담당자 → 보호자)을 씁니다. */
export function buildAliases(names: RelatedNames): NameAlias[] {
  const seen = new Set<string>([compact(names.recipientName)]);
  const numbered = (list: readonly string[], prefix: string): NameAlias[] =>
    list
      .filter((name) => !seen.has(compact(name)) && seen.add(compact(name)))
      .map((name, index) => ({ name, alias: `${prefix}${letters(index)}` }));
  return [
    { name: names.recipientName, alias: "대상자A" },
    ...numbered(names.careWorkerNames, "지원사"),
    ...numbered(names.staffNames ?? [], "담당자"),
    ...numbered(names.guardianNames ?? [], "보호자"),
  ];
}

/** 선택한 대상자와 올린 생활지원사의 이름을 가명으로 바꿉니다. */
export function aliasesFor(input: { recipientName: string; careWorkerName: string }): NameAlias[] {
  return buildAliases({ recipientName: input.recipientName, careWorkerNames: [input.careWorkerName] });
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

// ── 전화번호·주민등록번호·생년월일·주소 ─────────────────────────────────
// 글자 모양으로 찾으므로 모든 표기를 잡지는 못합니다. 반대로 "운동 30분", "약으로 2회" 같은 기록을 주소로 잘못 가리지 않게 좁게 잡습니다.

type SensitiveKind = "주민등록번호" | "전화번호" | "생년월일" | "주소";

/** 대상자의 등록 값. 글에 그대로 적혀 있으면 모양과 상관없이 가립니다. */
export interface KnownPersonalInfo {
  /** `recipients.birth_date` (YYYY-MM-DD) */
  birthDate?: string | null;
  /** `recipients.address_region` (읍·면·동까지) */
  addressRegion?: string | null;
}

/** 숫자 뒤에 오면 건물 번호가 아니라 횟수·시간·양인 말 */
const NOT_COUNT = "(?!\\d|\\s*(?:회|번(?!지|길)|일|시|분|초|개|명|정|알|잔|끼|층|도|년|월|주|세|살|차|걸음|바퀴|가지|k|m|c|g|l|%|℃|~|-|:|\\.\\d))";
const NUMBER = "\\d{1,4}(?:-\\d{1,4})?(?:번지|번길\\s?\\d{1,4}(?:-\\d{1,4})?)?";
const PROVINCE =
  "(?:서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충청[남북]|충[남북]|전라[남북]|전[남북]|경상[남북]|경[남북]|제주)(?:특별자치시|특별자치도|특별시|광역시|도|시)?";

const SENSITIVE_RULES: Array<{ kind: SensitiveKind; pattern: RegExp }> = [
  { kind: "주민등록번호", pattern: /(?<!\d)\d{6}\s*-\s*[1-8]\d{6}(?!\d)|(?<!\d)\d{6}[1-8]\d{6}(?!\d)/g },
  { kind: "전화번호", pattern: /(?<!\d)\(?(?:\+82[\s.-]*\(?0?\)?|0)1[016-9]\)?[\s.-]*\d{3,4}[\s.-]*\d{4}(?!\d)/g },
  { kind: "전화번호", pattern: /(?<![\d.\-/]\s?)\(?0(?:2|[3-6]\d|70|50\d)\)?[\s.-]*\d{3,4}[\s.-]*\d{4}(?!\d)/g },
  // 이름표("생년월일: ")는 남기고 값만 가립니다.
  { kind: "생년월일", pattern: /(?<=(?:생년월일|생일|출생일?)\s*[:：은이]?\s*)(?:(?:19|20)?\d{2}\s*[-./년]\s*\d{1,2}\s*[-./월]\s*\d{1,2}(?:\s*일)?|(?:19|20)?\d{6})(?!\d)/g },
  { kind: "생년월일", pattern: /(?<!\d)(?:19|20)?\d{2}\s*년\s*생/g },
  { kind: "주소", pattern: /(?<=주소[ \t]*[:：][ \t]*)(?!예|네|아니|맞|확인|없|\[)\S[^\n]*/g },
  {
    kind: "주소",
    pattern: new RegExp(
      `${PROVINCE}\\s+(?!다시|잠시|역시|즉시|당시|친구|누구|식구)[가-힣]{1,5}(?:시|군|구)(?![가-힣])(?:\\s+[가-힣]{1,5}구(?![가-힣]))?(?:\\s+[가-힣0-9]{1,10}(?:읍|면|동|리|로|길|가)(?![가-힣]))*(?:\\s*${NUMBER}${NOT_COUNT})?`,
      "g",
    ),
  },
  { kind: "주소", pattern: new RegExp(`(?<![가-힣])[가-힣][가-힣0-9]{0,9}(?<!으|대)(?:로|길)\\s?${NUMBER}${NOT_COUNT}`, "g") },
  { kind: "주소", pattern: /[가-힣][가-힣0-9]{0,6}(?:동|리|가)\s?\d{1,4}(?:-\d{1,4})?번지/g },
  { kind: "주소", pattern: /(?<!\d)\d{1,4}동\s?\d{1,4}호|(?<!\d)\d{2,4}호(?!선|차|점|봉|\d)/g },
];

function knownPatterns(known: KnownPersonalInfo): Array<{ kind: SensitiveKind; pattern: RegExp }> {
  const rules: Array<{ kind: SensitiveKind; pattern: RegExp }> = [];
  const date = known.birthDate ? /^(\d{2})(\d{2})-(\d{2})-(\d{2})$/.exec(known.birthDate) : null;
  if (date) {
    const [, century, year, month, day] = date as unknown as [string, string, string, string, string];
    const loose = (value: string) => `0?${Number(value)}`;
    rules.push({
      kind: "생년월일",
      pattern: new RegExp(`(?<!\\d)(?:(?:${century})?${year}\\s*[-./년]\\s*${loose(month)}\\s*[-./월]\\s*${loose(day)}(?:\\s*일)?|(?:${century})?${year}${month}${day})(?!\\d)`, "g"),
    });
  }
  const region = known.addressRegion?.trim().split(/\s+/) ?? [];
  const last = region.at(-1) ?? "";
  if (region.length > 1) {
    rules.push({ kind: "주소", pattern: new RegExp(region.map(escapeRegExp).join("\\s*"), "g") });
  }
  if (/^.{2,}(?:읍|면|동|리|가)$/.test(last)) {
    rules.push({ kind: "주소", pattern: new RegExp(escapeRegExp(last), "g") });
  }
  return rules;
}

const TOKEN = /\[(주민등록번호|전화번호|생년월일|주소)(\d+)\]/g;

export interface PersonalInfoMasker {
  /** LLM에 보낼 글: 이름은 가명, 전화번호·주소 등은 자리표 */
  mask(text: string): string;
  /** 받은 글을 원문 값으로 되돌립니다(문서 추출의 메모처럼 원문을 그대로 옮기는 자리) */
  restore(text: string): string;
  /** 이름만 되돌리고 자리표는 "(전화번호 생략)"처럼 둡니다(보고서 문장처럼 주소·전화번호를 싣지 않는 자리) */
  restoreNamesOnly(text: string): string;
  /** 등록된 이름이 남았는지. 남았으면 보내지 않습니다. */
  hasNameLeft(text: string): boolean;
}

/** 요청 하나에 하나씩 만듭니다. 같은 값은 같은 자리표가 됩니다. */
export function createPersonalInfoMasker(aliases: readonly NameAlias[], known: KnownPersonalInfo = {}): PersonalInfoMasker {
  const rules = [...knownPatterns(known), ...SENSITIVE_RULES];
  const tokens = new Map<string, string>();
  const originals = new Map<string, string>();
  const tokenOf = (kind: SensitiveKind, original: string): string => {
    const key = `${kind}:${original}`;
    const token = tokens.get(key) ?? `[${kind}${tokens.size + 1}]`;
    tokens.set(key, token);
    originals.set(token, original);
    return token;
  };
  return {
    mask(text) {
      const masked = rules.reduce((out, { kind, pattern }) => out.replace(pattern, (found) => tokenOf(kind, found)), text);
      return maskLabeledNames(replaceNames(masked, aliases));
    },
    restore: (text) => restoreNames(text, aliases).replace(TOKEN, (token) => originals.get(token) ?? token),
    restoreNamesOnly: (text) => restoreNames(text, aliases).replace(TOKEN, (_token, kind: string) => `(${kind} 생략)`),
    hasNameLeft: (text) => containsAnyName(text, aliases),
  };
}
