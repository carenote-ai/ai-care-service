// LLM에 보내기 전에 개인정보를 가명·자리표로 바꿉니다 (명세 04 F-RPT-02 3번, 개발 가이드 4 "LLM 프롬프트에는 실명 대신 가명").
// 문서 추출(#152)·일일 리포트(#115)가 쓰고, 보고서 색인(#165)·챗봇(#167)도 이 파일의 함수를 씁니다. 같은 일을 하는 함수를 따로 만들지 않습니다.
//  - 등록된 이름(대상자, 생활지원사, 배정 담당자, 보호자) → `대상자A`·`지원사A` 같은 가명
//  - 글 속 전화번호·주민등록번호·생년월일·주소 → `[전화번호1]` 같은 자리표

import { createHmac } from "node:crypto";

export interface NameAlias {
  name: string;
  alias: string;
  /** 가명을 되돌릴 때 실명 대신 쓸 글(같은 기관의 다른 대상자는 "다른 분"). 없으면 실명 */
  restoreAs?: string;
}

/** 이 글에 나온 사람이 지금 보는 사람에게 보일 수 없을 때 쓰는 말(F-CHAT-03 6번) */
export const OTHER_PERSON_LABEL = "다른 분";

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
  const byAlias = new Map(entries.map((entry) => [entry.alias, entry.restoreAs ?? entry.name.trim()]));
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
  /** 같은 기관의 다른 대상자. 메모에 잘못 적힌 이름도 LLM에 가기 전에 가리고, 되돌릴 때는 "다른 분"으로 둡니다(#897). */
  otherRecipientNames?: readonly string[];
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
    ...numbered(names.otherRecipientNames ?? [], "다른분").map((entry) => ({ ...entry, restoreAs: OTHER_PERSON_LABEL })),
  ];
}

export type PseudonymKind = "대상자" | "담당자" | "보호자";

/** 사람 ID를 비밀 키로 HMAC-SHA256 처리한 앞 8자리의 고정 표기(F-CHAT-01 2번). 색인(#165)과 챗봇 질문(#167)이 같은 사람을 같은 표기로 씁니다. */
export function pseudonymToken(kind: PseudonymKind, personId: string, key: string): string {
  return `[${kind}:${createHmac("sha256", key).update(personId).digest("hex").slice(0, 8)}]`;
}

/** 사람마다 고정 가명 하나. 같은 이름이 여럿이면 목록에서 앞선 사람의 표기를 씁니다. */
export function buildPseudonymAliases(people: readonly { kind: PseudonymKind; id: string; name: string }[], key: string): NameAlias[] {
  const seen = new Set<string>();
  return people
    .filter((person) => !seen.has(compact(person.name)) && seen.add(compact(person.name)))
    .map((person) => ({ name: person.name, alias: pseudonymToken(person.kind, person.id, key) }));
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

/** PDF에는 붙임표(-) 말고 다른 줄표(‐ ‑ – — − －)도 흔합니다. 문자 묶음 안에 넣어 씁니다. */
const DASH = "\\-\u2010-\u2015\u2212\uFF0D";
/** 전화번호 숫자 묶음 사이 */
const PHONE_GAP = `[\\s./${DASH}]*`;

/** 숫자 뒤에 오면 건물 번호가 아니라 횟수·시간·양인 말 */
const COUNTERS = "회|번(?!지|길)|일|시|분|초|개|명|정|알|잔|끼|층|도|년|월|주|세|살|차|대|걸음|바퀴|가지|세트|군데|곳";
/** 띄어 쓴 말은 뒤가 조사이거나 끝일 때만 셈말로 봅니다("12 정문 앞"의 "정"은 셈말이 아님). */
const NOT_COUNT = `(?!\\d|\\s*[/~:${DASH}]|\\.\\d|\\s*(?:k|m|c|g|l|%|℃)|(?:${COUNTERS})|\\s+(?:${COUNTERS})(?:씩|간|정도|동안|쯤|가량|이상|마다|째|후|전|을|를|이|가|은|는|도|만|에)?(?![가-힣]))`;
const NUMBER = `\\d{1,4}(?:[${DASH}]\\d{1,4})?(?:번지|번길\\s?\\d{1,4}(?:[${DASH}]\\d{1,4})?)?`;
const PROVINCE =
  "(?:서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충청[남북]|충[남북]|전라[남북]|전[남북]|경상[남북]|경[남북]|제주)(?:특별자치시|특별자치도|특별시|광역시|도|시)?";
/** 시·군·구·동으로 끝나지만 땅 이름이 아닌 흔한 말 */
const NOT_PLACE = "(?!(?:다시|잠시|역시|즉시|당시|혹시|몹시|반드시|수시|상시|임시|동시|일시|접시|친구|누구|식구|가구|도구|기구|입구|출구|욕구|요구|탁구|축구|야구|농구|배구)(?![가-힣]))";
/**
 * 동·리로 끝나지만 땅 이름이 아닌 말. 낱말 전체가 같을 때만 뺍니다("정자동"의 "자동", "청운동"의 "운동"은 땅 이름).
 * "걷기운동"처럼 앞에 두 글자 이상 붙은 움직임 말도 뺍니다.
 */
const NOT_COMMON =
  "(?<!(?<![가-힣])(?:[팔손목발몸눈입]?운동|활동|이동|행동|거동|작동|자동|진동|노동|[양왼]?다리|오른다리|허리|[뒷앞]?머리|소리|목소리|[잠옆앞]?자리|거리|정리|관리|처리|요리|빨리|멀리|미리))(?<![가-힣]{2}(?:운동|활동|이동|행동|거동))";
const CITY = `(?<![가-힣])${NOT_PLACE}[가-힣]{1,6}(?:시|군|구)`;
const DISTRICT = `${NOT_PLACE}[가-힣]{1,5}구(?![가-힣])`;
/** 읍·면·동·리·로·길 이름 하나. 앞에 시·도나 "시 + 구"가 있으면 땅 이름이 분명해 흔한 말을 빼지 않습니다("이동"도 동 이름). */
const ANY_LOCALITY = "[가-힣][가-힣0-9]{0,9}(?:읍|면|동|리|로|길|가)";
const LOCALITY = `${ANY_LOCALITY}${NOT_COMMON}`;
/**
 * 도로명처럼 보이지만 "~로"가 붙은 흔한 말. 바로 뒤에 숫자가 오면 측정값·횟수·119입니다.
 * "퇴계로"·"경기로"처럼 실제 도로명과 끝 글자만 같은 것은 빼지 않도록 낱말로 적습니다.
 */
const NOT_ROAD_WORDS = [
  "바로|서로|새로|별로|따로|주로|홀로|때로|수시로|스스로|실제로|차례로|추가로|전화로|후로|[식이그오직전]후로|차로|대체로|전체로|자체로",
  "숫자로|종류로|경로로|순서로|단위로|통로|진로|위로|아래로|뒤로|도보로|하루로|걸음걸이로|침대로|의자로|문제로|이유로|정도로|비율로|상태로|하나로",
  "[가-힣]*(?:혈압|체온|체중|혈당|맥박|심박|온도|습도|포화도|측정|만보|시)계로",
  "[가-힣]*(?<![경장])기로",
  "[가-힣]*(?:카메라|아니라|동차|용차|기차|폰|약|검사|점수|횟수|수치|속도|자세|결과|최대|최소|그대|말씀대|평소대|계획대|처방대|예정대|순서대|안내대|지시대|으)로",
].join("|");
const NOT_ROAD = `(?!(?:${NOT_ROAD_WORDS})\\s?\\d)`;

const rule = (kind: SensitiveKind, pattern: string): { kind: SensitiveKind; pattern: RegExp } => ({ kind, pattern: new RegExp(pattern, "g") });

const SENSITIVE_RULES: Array<{ kind: SensitiveKind; pattern: RegExp }> = [
  rule("주민등록번호", `(?<!\\d)\\d{6}\\s*[${DASH}]?\\s*[1-8]\\d{6}(?!\\d)`),
  rule("전화번호", `(?<!\\d)\\(?(?:\\+82[\\s.${DASH}]*\\(?0?\\)?|0)1[016-9]\\)?${PHONE_GAP}\\d{3,4}${PHONE_GAP}\\d{4}(?!\\d)`),
  rule("전화번호", `(?<![\\d./${DASH}]\\s?)\\(?0(?:2|[3-6]\\d|70|50\\d)\\)?${PHONE_GAP}\\d{3,4}${PHONE_GAP}\\d{4}(?!\\d)`),
  // 이름표("생년월일: ")는 남기고 값만 가립니다.
  rule(
    "생년월일",
    `(?<=(?:생년월일|생일|출생일?)\\s*[:：은이]?\\s*)(?:(?:19|20)?\\d{2}\\s*[./년${DASH}]\\s*\\d{1,2}\\s*[./월${DASH}]\\s*\\d{1,2}(?:\\s*일)?|(?:19|20)?\\d{6})(?!\\d)`,
  ),
  // "30년 생활"처럼 이어지는 다른 말은 뺍니다.
  rule("생년월일", "(?<!\\d)(?:19|20)?\\d{2}\\s*년\\s*생(?!활|존|산|일|신|계|각|겼|긴)"),
  { kind: "주소", pattern: /(?<=주소[ \t]*[:：][ \t]*)(?!예|네|아니|맞|확인|없|\[)\S[^\n]*/g },
  // 시·도 이름이 있으면 번지가 없어도, 없으면 "시 + 구 + 동"이거나 번지·건물 번호가 있을 때 가립니다.
  rule("주소", `${PROVINCE}\\s+${CITY}(?![가-힣])(?:\\s+${DISTRICT})?(?:\\s+${ANY_LOCALITY}(?![가-힣]))*(?:\\s*${NUMBER}${NOT_COUNT})?`),
  rule("주소", `${CITY}\\s+(?:${DISTRICT}\\s+)?(?:${LOCALITY}\\s+)?${LOCALITY}\\s?${NUMBER}${NOT_COUNT}`),
  rule("주소", `${CITY}\\s+${DISTRICT}\\s+${ANY_LOCALITY}(?:\\s?${NUMBER}${NOT_COUNT})?`),
  rule("주소", `(?<![가-힣])[가-힣]{1,6}(?:읍|면)\\s+[가-힣][가-힣0-9]{0,6}리${NOT_COMMON}\\s?${NUMBER}${NOT_COUNT}`),
  rule("주소", `(?<![가-힣])${NOT_ROAD}[가-힣][가-힣0-9]{0,9}(?:로|길)(?:\\s?\\d가)?\\s?${NUMBER}${NOT_COUNT}`),
  rule("주소", `[가-힣][가-힣0-9]{0,6}(?:동|리|가)\\s?\\d{1,4}(?:[${DASH}]\\d{1,4})?번지`),
  rule("주소", `(?<![가-힣])[가-힣][가-힣0-9]{0,6}동${NOT_COMMON}\\s?\\d{1,4}[${DASH}]\\d{1,4}${NOT_COUNT}`),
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
      pattern: new RegExp(`(?<!\\d)(?:(?:${century})?${year}\\s*[./년${DASH}]\\s*${loose(month)}\\s*[./월${DASH}]\\s*${loose(day)}(?:\\s*일)?|(?:${century})?${year}${month}${day})(?!\\d)`, "g"),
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
