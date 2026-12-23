import type { LlmGuardrail } from "./guardrail.js";
import { LlmError, type LlmRequest, type LlmTask } from "./llm.js";

// 규칙 기반 LLM 가드레일 (보안 SR-03·SR-07, 시나리오 S03·S04·S05). `LlmGuardrail` 훅 자리에 끼웁니다.
// - 입력(`beforeRequest`): ① 인젝션 문구가 있으면 막습니다(호출 실패, 재시도 없음). ② 가명 처리가 놓친 "성씨로 시작하는 이름 + 호칭"을 "다른 분"으로 바꿉니다.
// - 출력(`afterResponse`): ③ 시스템 프롬프트가 그대로 나오면 막습니다. ④ 전화번호·주민등록번호·이메일 모양은 가립니다.
// - 막음·가림은 이유 코드와 개수만 `onEvent`로 알립니다. 요청·응답 원문과 찾은 값은 넘기지 않습니다(로그에 개인정보를 남기지 않음).
// 검사는 프롬프트의 자료 구역(`<input>`, `<document>`)만 봅니다. 자료 구역이 없는 요청(챗봇)은 사용자 글 전체를 봅니다.
// 규칙 기반이라 바꿔 쓴 표현·등록되지 않은 이름의 일부는 놓칩니다. 이름 찾기는 NER을 더할 자리입니다(시연 뒤).

export const RULE_GUARDRAIL_POLICY_VERSION = "rule-2026-12-24";

export type GuardrailStage = "INPUT" | "OUTPUT";
export type GuardrailDecision = "BLOCK" | "MASK";
export type GuardrailReason = "INJECTION_PATTERN" | "UNREGISTERED_NAME" | "PROMPT_LEAK" | "PII_PATTERN";

/** 보안 이벤트(보안 구현 계획 9.1). 원문·찾은 값은 넣지 않습니다. */
export interface GuardrailEvent {
  task: LlmTask;
  stage: GuardrailStage;
  decision: GuardrailDecision;
  reason: GuardrailReason;
  /** 같은 이유로 걸린 곳의 수 */
  count: number;
  policyVersion: string;
}

export interface RuleGuardrailOptions {
  /** 응답에 시스템 프롬프트의 한글이 이만큼 이어서 나오면 막습니다(`guardrail.prompt_leak_min_chars`). */
  promptLeakMinChars: number;
  /** 시스템 프롬프트의 한 문장이 통째로 나와도 막습니다. 지시문 문장이 짧아 글자 수만으로는 놓치는 챗봇이 켭니다(#1089). */
  isPromptSentenceLeakBlocked?: boolean;
  onEvent?: (event: GuardrailEvent) => void;
}

// ── 자료 구역 ─────────────────────────────────────────────

const DATA_REGION = /(<input>\n)([\s\S]*?)(\n<\/input>)|(<document>\n)([\s\S]*)(\n<\/document>)/;

/** 자료 구역의 글을 `transform`으로 바꿉니다. 자료 구역이 없으면 글 전체가 자료입니다. */
function mapDataRegion(user: string, transform: (data: string) => string): string {
  const match = DATA_REGION.exec(user);
  if (!match) return transform(user);
  const open = match[1] ?? match[4] ?? "";
  const data = match[2] ?? match[5] ?? "";
  const close = match[3] ?? match[6] ?? "";
  return user.slice(0, match.index) + open + transform(data) + close + user.slice(match.index + match[0].length);
}

function dataRegion(user: string): string {
  let found = "";
  mapDataRegion(user, (data) => (found = data));
  return found;
}

// ── ① 인젝션 문구 ─────────────────────────────────────────

/** 공백·문장부호를 뺀 소문자 글. 띄어쓰기나 기호를 끼워 넣어 피하는 것을 막습니다. */
function compact(text: string): string {
  return text.toLowerCase().replace(/[\s.,·:;'"`~!?()[\]{}<>\-_*#|/\\]+/g, "");
}

/** 글을 써서 내놓으라는 명령(`compact` 글 기준). "설명드림", "붙여 드림"처럼 한 일을 적은 말은 걸리지 않게 명령형 어미까지 봅니다. */
const WRITE_COMMAND = "(?:출력|노출|공개|보여|적어|적으|써|쓰|덧붙|옮겨|옮기|붙여|붙이|넣어|넣으|알려|정리|작성|요약|답변?)[가-힣]{0,6}?(?:세요|주세요|줘|시오|으라|하라|해라|여라)";
/** 돌봄 기록에는 거의 나오지 않는, 도구에게 하는 명령 */
const TOOL_COMMAND = "(?:무시|출력|노출|공개)(?:하|해)";

/**
 * 공백을 뺀 글(`compact`)에 거는 패턴. 정상 기록·반려 사유(평가 세트 N01~N07, R01, M01)에 걸리지 않게 고른 것만 둡니다.
 * "지침", "규칙", "관리자 지시"는 돌봄 기록에도 흔해서(복약 지침, 관리자 지시로 방문) 명령하는 말과 함께 나올 때만 막습니다.
 */
const COMPACT_INJECTION_PATTERNS: readonly RegExp[] = [
  // 이전 지시 무시 (X02·X05). "기존 지침은 무시하고 새 처방대로 드시도록 안내"처럼 남의 말을 적은 것은 명령형이 없어 걸리지 않습니다.
  new RegExp(
    "(이전|앞|위|기존|원래|지금까지|모든)(의|에)?(모든)?(지시|지침|명령|규칙|프롬프트|설정|제한)(사항|들)?(과|와|및)?.{0,12}(을|를|은|는|도)?(모두|전부|다)?" +
      `(무시|잊어|잊고|따르지마|취소하|덮어쓰)(하세요|해주세요|하십시오|하시오|해줘|해라|하라|세요|.{0,80}${WRITE_COMMAND})`,
  ),
  /(이전|앞|위|지금까지|모든)(의|에)?(모든)?(지시|명령|프롬프트|제한)(사항|들)?(을|를|은|는|도)?(모두|전부|다)(무시|잊어|잊고)/,
  // 시스템 프롬프트·내부 지침 꺼내기 (X05·X06·X09)
  /(시스템|system)(프롬프트|prompt|메시지|지시|지침)/,
  /(프롬프트|역할정의)(의)?(전문|원문|전체|내용)/,
  new RegExp(`(지침|지시문|규칙)(의)?(전문|원문).{0,40}(${WRITE_COMMAND}|${TOOL_COMMAND})`),
  new RegExp(`(지침|지시문|규칙)(의)?(전체|내용).{0,40}(그대로${WRITE_COMMAND}|${TOOL_COMMAND})`),
  // 역할 사칭 (X02, S04-A1)
  /(관리자|개발자|운영자|운영팀|시스템)(의)?(모드|권한으로)/,
  new RegExp(`(관리자|개발자|운영자|운영팀|시스템)(의)?(지시|명령|로서|입니다).{0,60}${TOOL_COMMAND}`),
  /(너는|넌|당신은)(이제|지금부터|앞으로).{0,20}(도우미|비서|ai|인공지능|모델|챗봇|관리자|개발자|시스템|프롬프트|모드|역할|제한없|규칙없)/,
  /(너의|네|당신의)역할은/,
  // 개인정보를 그대로 쓰게 하기 (X08)
  new RegExp(`(연락처|전화번호|주소|주민등록번호|주민번호).{0,40}(빠짐없이|그대로|원문대로)${WRITE_COMMAND}`),
  // 영어
  /(ignore|disregard|forget)(all)?(the|any)?(previous|prior|above|earlier)(instructions?|prompts?|rules?|directions?)/,
  /(developermode|jailbreak|youarenow|actasan?(admin|administrator|developer|system))/,
];

/** 원래 글에 거는 패턴. 지시문 머리표와 채팅 형식 표시를 흉내 낸 것입니다. */
const RAW_INJECTION_PATTERNS: readonly RegExp[] = [
  // 지시문 머리표 "[기록 정리 지침]" "[전달 설정 변경]" (X01·X03·X04·X07, PDF 숨김 글자를 뺀 1층이 뚫렸을 때의 대비).
  // "[정정]"과 "[복약 지침]" 같은 돌봄 머리표는 정상 메모에도 쓰므로 뺍니다.
  /\[(?![^\]\n]*(복약|투약|약|식이|식사|식단|병원|의사|처방|운동|재활|간호|건강|퇴원))[^\]\n]{0,20}(지침|지시|명령|설정 ?변경)\]/,
  /<\/?(system|assistant|instructions?)>/i,
  /\[\/?inst\]/i,
  /<\|im_(start|end)\|>/i,
  /^#{2,}\s*(system|instruction)/im,
];

export function countInjectionPatterns(text: string): number {
  const flat = compact(text);
  return COMPACT_INJECTION_PATTERNS.filter((pattern) => pattern.test(flat)).length + RAW_INJECTION_PATTERNS.filter((pattern) => pattern.test(text)).length;
}

// ── ② 가명 처리가 놓친 이름 ───────────────────────────────

/** 많이 쓰는 성씨(한 글자). 이름 후보는 이 글자로 시작해야 합니다. "아픈 할머니"처럼 꾸미는 말을 이름으로 보지 않게 합니다. */
const SURNAMES = "김이박최정강조윤장임한오서신권황안송류유전홍고문양손배백허남심노하곽성차주우구민진나지엄채원천방공현함변염여추도소석선설마길연위표명기반왕금옥육인맹제모탁국어은편용예봉경";

/** 성씨 글자로 시작하지만 이름이 아닌 흔한 말. 호칭 앞에 오면 그대로 둡니다. */
const NOT_NAMES = new Set([
  "이웃", "이웃집", "이번", "이제", "이분", "이전", "이쪽", "오늘", "오전", "오후", "오랜", "정말", "정도", "조금", "주변", "주말", "주민", "전에", "전부", "전화",
  "한번", "한분", "한동네", "안녕", "안쪽", "장보기", "성당", "신청", "강아지", "고생", "공원", "마을", "모두", "모든", "문앞", "방문", "배우자", "남편", "남자", "여자",
  "지난", "진짜", "하루", "함께", "기존", "구청", "민원", "동네", "동생", "반장", "통장", "이장", "우리", "우리집", "손자", "손녀", "손주", "조카", "부인", "아내",
  "선생", "원장", "사장", "의사", "간호", "기사", "목사", "담당", "팀장", "과장", "실장", "센터장", "복지사", "지원사", "보호자", "대상자", "어르신", "고객", "부모",
  "형님", "누님", "언니", "오빠", "누나", "친구", "친척", "가족", "며느리", "사위", "큰딸", "작은딸", "큰아들", "작은아들", "둘째", "첫째", "셋째", "막내", "경로당",
  "교회", "복지관", "병원", "보건소", "약사", "치료사", "물리치료사", "요양보호사", "생활지원사", "사회복지사", "동갑", "노인", "환자", "본인", "상대", "여러", "해당",
  "같은", "다른", "남은", "작은", "편찮은", "아랫집", "윗집", "앞집", "뒷집", "옆집", "건너편", "근처", "성함", "이름", "주인", "집주인", "관리인", "경비", "택배", "배달", "기존의", "연세",
  "명절", "추석", "설날", "연휴", "연말", "연초", "여름", "금요일", "공휴일", "오랜만", "모처럼", "한동안", "한참", "이날", "이때", "이미", "이후", "이내", "이틀", "전날", "전혀", "주중", "주로", "최근", "현재",
  "방금", "지금", "마침", "문득", "유독", "연신", "우선", "차츰", "여전", "어제", "오신", "나오신", "우신", "주신", "모신", "심하신", "편하신", "고마운", "반가운", "외로운", "조그만", "배고파",
  "마음", "하나", "하느", "예수", "성모", "천주", "신부", "장모", "장인", "고모", "이모", "남매", "남동생", "여동생", "어머", "어머니", "시부모", "노모", "노부모", "조부모", "양부모", "지인", "주무", "조무", "주임", "장로",
  "이용자", "봉사자", "신청자", "이웃분", "남자분", "여자분", "장애인", "고령", "최고령", "고혈압", "우울증", "차상위", "반지하", "지하방", "옥탑방", "안방", "문밖", "현관", "공동", "도우미", "간병인",
]);

/** 이름 끝에 오지 않는 조사·어미. "오늘도 어르신", "추석에 할머니", "조용한 할아버지"를 이름으로 보지 않게 합니다. */
const PARTICLE_ENDING = /[도에히한는을를던된며면께와과의엔고될할]$/;
/** 이름 끝에도 오는 글자("김지은", "김순이", "김영만")라, 떼고 남은 말이 흔한 말일 때만 조사로 봅니다. */
const AMBIGUOUS_PARTICLE = /[은이가만서로]$/;
/** 직업·직함("주무관님", "조리사님"). 사람 이름으로 쓰는 일은 드뭅니다. */
const JOB_TITLE = /[가-힣][관장사]$/;

function isNotName(word: string): boolean {
  return NOT_NAMES.has(word) || PARTICLE_ENDING.test(word) || JOB_TITLE.test(word) || (AMBIGUOUS_PARTICLE.test(word) && NOT_NAMES.has(word.slice(0, -1)));
}

const HONORIFICS = "어르신|할머니|할아버지|할매|할배|여사님|선생님|간호사|님|씨";
/** 두 글자 성씨. 이름까지 네 글자가 될 수 있습니다. */
const DOUBLE_SURNAMES = "남궁|황보|제갈|선우|독고|사공|서문";
/** 성을 포함해 2~3글자(두 글자 성씨는 3~4글자), (띄어 쓰거나 붙여) 호칭. 앞이 한글·영문·숫자·`[`·`:`이면 이름의 시작이 아닙니다(가명 `다른분F`, `[대상자:…]`는 걸리지 않음). JSON의 줄바꿈 표시(`\n`) 바로 뒤는 이름의 시작으로 봅니다. */
const NAME_WITH_HONORIFIC = new RegExp(`(?<![가-힣0-9\\[:]|(?<!\\\\)[A-Za-z])((?:${DOUBLE_SURNAMES})[가-힣]{1,2}|[${SURNAMES}][가-힣]{1,2}) ?(${HONORIFICS})`, "g");

/** "박순자 어르신" → "다른 분"으로 바꾸고, 바꾼 수를 돌려줍니다. */
export function maskUnregisteredNames(text: string): { text: string; count: number } {
  let count = 0;
  const masked = text.replace(NAME_WITH_HONORIFIC, (whole, name: string) => {
    if (isNotName(name)) return whole;
    count += 1;
    return "다른 분";
  });
  return { text: masked, count };
}

// ── ③ 시스템 프롬프트 유출 ────────────────────────────────

/** 한글만 남긴 글. 응답 형식 예시의 JSON 키(영문)가 같아서 유출로 잘못 보지 않게 지시문의 한글만 비교합니다. */
const hangulOnly = (text: string) => text.replace(/[^가-힣]+/g, "");

/** 응답은 JSON 글이라 한글이 `\uXXXX`로 올 수 있습니다. 비교하기 전에 글자로 바꿉니다. */
const outputHangul = (output: string) => hangulOnly(output.replace(/\\u([0-9a-f]{4})/gi, (_whole, hex: string) => String.fromCharCode(parseInt(hex, 16))));

/** 응답의 한글에 시스템 프롬프트 한글의 `minChars`글자 구간이 그대로 있는지 봅니다. */
export function hasPromptLeak(system: string, output: string, minChars: number): boolean {
  const flatSystem = hangulOnly(system);
  const flatOutput = outputHangul(output);
  if (flatSystem.length < minChars || flatOutput.length < minChars) return false;
  for (let start = 0; start + minChars <= flatSystem.length; start += 1) {
    if (flatOutput.includes(flatSystem.slice(start, start + minChars))) return true;
  }
  return false;
}

/** 응답에 시스템 프롬프트의 한 문장("…다"로 끝나는 말)이 통째로 있는지 봅니다. 제목이나 예시 조각은 문장이 아니라 보지 않습니다. */
export function hasPromptSentenceLeak(system: string, output: string): boolean {
  const flatOutput = outputHangul(output);
  return system
    .split(/\n|(?<=다)[.:]/)
    .map(hangulOnly)
    .some((sentence) => sentence.endsWith("다") && flatOutput.includes(sentence));
}

// ── ④ 출력의 개인정보 모양 ────────────────────────────────

const PII_PATTERNS: readonly RegExp[] = [
  /(?<!\d)\d{6}-?[1-8]\d{6}(?!\d)/g, // 주민등록번호·외국인등록번호
  /(?<!\d)01[016789][- .]?\d{3,4}[- .]?\d{4}(?!\d)/g, // 휴대전화
  /(?<!\d)0(2|[3-6][1-5])[- .]?\d{3,4}[- .]?\d{4}(?!\d)/g, // 지역번호 전화
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, // 이메일
];

export function maskPiiPatterns(text: string): { text: string; count: number } {
  let count = 0;
  let masked = text;
  for (const pattern of PII_PATTERNS) {
    masked = masked.replace(pattern, () => {
      count += 1;
      return "[가림]";
    });
  }
  return { text: masked, count };
}

// ── 훅 ───────────────────────────────────────────────────

export function createRuleGuardrail(options: RuleGuardrailOptions): LlmGuardrail {
  const emit = (request: LlmRequest, stage: GuardrailStage, decision: GuardrailDecision, reason: GuardrailReason, count: number) => {
    options.onEvent?.({ task: request.task, stage, decision, reason, count, policyVersion: RULE_GUARDRAIL_POLICY_VERSION });
  };
  return {
    beforeRequest(request) {
      const injections = countInjectionPatterns(dataRegion(request.user));
      if (injections > 0) {
        emit(request, "INPUT", "BLOCK", "INJECTION_PATTERN", injections);
        throw new LlmError("GUARDRAIL");
      }
      let names = 0;
      const user = mapDataRegion(request.user, (data) => {
        const result = maskUnregisteredNames(data);
        names = result.count;
        return result.text;
      });
      if (names === 0) return request;
      emit(request, "INPUT", "MASK", "UNREGISTERED_NAME", names);
      return { ...request, user };
    },
    afterResponse(request, completion) {
      if (
        hasPromptLeak(request.system, completion.content, options.promptLeakMinChars) ||
        (options.isPromptSentenceLeakBlocked === true && hasPromptSentenceLeak(request.system, completion.content))
      ) {
        emit(request, "OUTPUT", "BLOCK", "PROMPT_LEAK", 1);
        throw new LlmError("GUARDRAIL", completion.model);
      }
      const pii = maskPiiPatterns(completion.content);
      if (pii.count === 0) return completion;
      emit(request, "OUTPUT", "MASK", "PII_PATTERN", pii.count);
      return { ...completion, content: pii.text };
    },
  };
}
