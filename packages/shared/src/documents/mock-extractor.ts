import type { LlmRequest } from "./llm.js";
import type { LlmExtractionOutput } from "./extraction.js";

// `LLM_PROVIDER=mock`일 때 문서 추출에 답하는 규칙 기반 가짜 구현. 평가 세트(`eval/inputs/`)의 "라벨 값" 줄 모양만 읽고 그 밖의 글은 null로 둡니다.
// 진짜 LLM이 아니므로 시연·정확도 확인에는 쓰지 않습니다(개발·시험용).

const LABELS = [
  "대상자 번호",
  "대상자 성명",
  "작성자",
  "일자",
  "시간",
  "제공 형태",
  "수신 여부",
  "음성 이상",
  "건강 컨디션",
  "식사",
  "복약",
  "정서",
  "특이사항",
  "체온",
  "혈압",
  "낙상 위험 환경",
  "화기·난방",
  "카메라(폰) 상태",
  "메모",
] as const;

const MAP = {
  serviceType: { "방문 안부확인": "VISIT", "전화 안부확인": "PHONE" },
  health: { 양호: "GOOD", 주의: "CAUTION", 이상: "ABNORMAL" },
  mealStatus: { 확인: "CONFIRMED", 거름: "SKIPPED", "확인 못 함": "UNKNOWN" },
  medication: { 복용: "TAKEN", 누락: "MISSED", "해당 없음": "NOT_APPLICABLE", "확인 못 함": "UNKNOWN" },
  emotion: { 안정: "STABLE", "우울·고독": "DEPRESSED_LONELY", "위기 언급": "CRISIS_MENTION" },
  specialNote: { 없음: "NONE", 있음: "PRESENT" },
  fallRiskEnv: { "이상 없음": "OK", "개선 필요": "NEEDS_FIX" },
  fireHeating: { "이상 없음": "OK", 이상: "ABNORMAL" },
  cameraStatus: { 정상: "OK", "위치 틀어짐": "MISALIGNED", "전원 문제": "POWER_ISSUE" },
  voiceAbnormality: { 없음: "NONE", "발음 어눌": "SLURRED", "반응 지연": "DELAYED", 기타: "OTHER" },
} as const;

function pick(group: Record<string, string>, value: string | undefined): string | null {
  return value && value in group ? (group[value] as string) : null;
}

/** 줄 단위로 "라벨 값"을 읽습니다. 메모 칸 뒤의 줄은 모두 메모의 이어짐으로 봅니다. */
function readRows(text: string): Map<string, string> {
  const rows = new Map<string, string>();
  let current: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    // 메모는 마지막 칸이라, 그 뒤 줄은 라벨 낱말로 시작해도 메모의 이어짐(줄 바꿈)입니다.
    if (current === "메모") {
      if (line !== "") {
        rows.set("메모", `${rows.get("메모") ?? ""}${line}`);
      }
      continue;
    }
    const label = LABELS.find((candidate) => line === candidate || line.startsWith(`${candidate} `) || line.startsWith(`${candidate}:`));
    if (label) {
      rows.set(label, line.slice(label.length).replace(/^[:\s]+/, ""));
      current = label;
    }
  }
  return rows;
}

export function mockExtract(text: string): LlmExtractionOutput {
  const rows = readRows(text);
  const date = /(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})/.exec(rows.get("일자") ?? "");
  const time = /(\d{2}:\d{2})\s*~\s*(\d{2}:\d{2})?/.exec(rows.get("시간") ?? "");
  const meal = rows.get("식사") ?? "";
  const mealStatus = pick(MAP.mealStatus, meal.replace(/\s*\(.*\)$/, "").trim());
  const mealCount = /\((\d+)끼\)/.exec(meal);
  const temperature = /(\d+(?:\.\d+)?)/.exec(rows.get("체온") ?? "");
  const pressure = /(\d+)\s*\/\s*(\d+)/.exec(rows.get("혈압") ?? "");
  const call = rows.get("수신 여부");
  const missed = /(\d+)회/.exec(call ?? "");
  const serviceType = pick(MAP.serviceType, rows.get("제공 형태"));
  const memo = rows.get("메모")?.trim();

  const record = {
    recipientCode: rows.get("대상자 번호")?.trim() || null,
    visitDate: date ? `${date[1]}-${date[2]!.padStart(2, "0")}-${date[3]!.padStart(2, "0")}` : null,
    startTime: time?.[1] ?? null,
    endTime: time?.[2] ?? null,
    serviceType,
    health: pick(MAP.health, rows.get("건강 컨디션")),
    mealStatus,
    mealCount: mealCount ? Number(mealCount[1]) : mealStatus === "SKIPPED" ? 0 : null,
    medication: pick(MAP.medication, rows.get("복약")),
    emotion: pick(MAP.emotion, rows.get("정서")),
    specialNote: pick(MAP.specialNote, rows.get("특이사항")),
    memo: memo ? memo.slice(0, 300) : null,
    temperatureC: temperature ? Number(temperature[1]) : null,
    systolicBp: pressure ? Number(pressure[1]) : null,
    diastolicBp: pressure ? Number(pressure[2]) : null,
    fallRiskEnv: pick(MAP.fallRiskEnv, rows.get("낙상 위험 환경")),
    fireHeating: pick(MAP.fireHeating, rows.get("화기·난방")),
    cameraStatus: pick(MAP.cameraStatus, rows.get("카메라(폰) 상태")),
    callResult: call ? (call.startsWith("미수신") ? "MISSED" : call.startsWith("수신") ? "ANSWERED" : null) : null,
    missedCallCount: call?.startsWith("미수신") ? Number(missed?.[1] ?? 1) : null,
    voiceAbnormality: pick(MAP.voiceAbnormality, rows.get("음성 이상")),
  } as LlmExtractionOutput["record"];

  const missing: LlmExtractionOutput["review"]["missing"] = [];
  const required = ["startTime", "endTime", "serviceType", "health", "mealStatus", "medication", "emotion", "specialNote"] as const;
  for (const field of required) {
    if (record[field] === null) {
      missing.push(field);
    }
  }
  // 칸은 있으나 선택지로 확정할 수 없는 표현("대충 드신 듯", "확인 못 함" 아닌 말)은 확인 필요로 둡니다.
  const ambiguous: LlmExtractionOutput["review"]["ambiguous"] = [];
  if (record.mealStatus === null && meal.trim() !== "") {
    ambiguous.push({ field: "mealStatus", evidence: meal.trim() });
    missing.splice(missing.indexOf("mealStatus"), 1);
  }
  return { record, review: { missing, ambiguous } };
}

/** `createLlmFromEnv`의 `mockResponders.DOCUMENT_EXTRACT`로 넘기는 함수. 프롬프트의 `<document>` 안 글을 읽습니다. */
export function mockDocumentExtractResponder(request: LlmRequest): string {
  const text = /<document>\n([\s\S]*)\n<\/document>/.exec(request.user)?.[1] ?? "";
  return JSON.stringify(mockExtract(text));
}
