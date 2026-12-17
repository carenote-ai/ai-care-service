import { parseDocument } from "yaml";

// 통합 시험용 설정 사본 (이슈 #110 할 일 2 "시계를 당기는 설정").
// 저장소의 config/detection.yaml은 고치지 않고, 읽은 내용에서 아래 값만 바꾼 사본을 만들어 api·worker에 `DETECTION_CONFIG_PATH`로 넘깁니다.
// 바꾸는 값은 시험 시간을 줄이는 것뿐이고, 체인의 규칙(단계 순서, 재확인, 상한)은 그대로 둡니다.

/** 체인 시간(초). 시연 프로필(demo)의 값과 같게 적어, 저장소 값이 바뀌어도 시험 시간이 늘지 않게 합니다. */
export const CHAIN_TIMINGS = {
  read_timeout_sec: 5,
  action_timeout_sec: 15,
  recheck_sec: 10,
  push_ttl_sec: 15,
} as const;

/**
 * 끊김 각본의 시간(초). 저장소 값(180초 끊김, 60초 점검)이면 각본 하나가 4분 넘게 걸려 줄입니다.
 * `heartbeat_interval_sec`는 워커의 끊김 점검 주기로도 쓰입니다(`startOfflineDetector`).
 */
export const OFFLINE_TIMINGS = {
  offline_threshold_sec: 10,
  heartbeat_interval_sec: 2,
} as const;

/** 저장소 설정 파일 내용에서 시험용 사본 내용을 만듭니다. 주석과 다른 값은 그대로 둡니다. */
export function buildChainTestConfig(yamlText: string): string {
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    throw new Error(`설정 파일을 읽지 못했습니다: ${doc.errors[0]?.message ?? "알 수 없음"}`);
  }
  doc.set("profile", "demo");
  for (const [key, value] of Object.entries(CHAIN_TIMINGS)) {
    requirePath(doc, ["profiles", "demo", "alert", key]);
    doc.setIn(["profiles", "demo", "alert", key], value);
  }
  for (const [key, value] of Object.entries(OFFLINE_TIMINGS)) {
    requirePath(doc, ["common", "device", key]);
    doc.setIn(["common", "device", key], value);
  }
  return doc.toString();
}

/** 키 이름이 바뀌었는데 사본이 새 키를 몰래 만들지 않도록, 바꿀 키가 원본에 있는지 먼저 봅니다. */
function requirePath(doc: ReturnType<typeof parseDocument>, path: readonly string[]): void {
  if (!doc.hasIn(path)) {
    throw new Error(`설정 파일에 ${path.join(".")} 키가 없습니다. 키 이름이 바뀌었으면 tools/chain-it/src/config.ts를 고치세요`);
  }
}
