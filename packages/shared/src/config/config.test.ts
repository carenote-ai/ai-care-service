import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { applyFallSensitivityPreset, FALL_SENSITIVITY_KEYS } from "./fall-sensitivity.js";
import { ConfigError, defaultConfigPath, loadAppliedConfig, loadAppliedConfigForStartup, loadConfig, loadConfigForStartup, parseAppliedConfig, parseConfig } from "./load.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const specPath = resolve(root, "docs/02-requirements/상세_기능_명세서/01_공통_기준.md");

// 시험에서 설정 파일 내용을 자유롭게 고치려고 느슨한 형을 씁니다.
/* eslint-disable @typescript-eslint/no-explicit-any */
function rawFile(): any {
  return parseYaml(readFileSync(defaultConfigPath(), "utf8"));
}

/** 설정 파일을 복사해 일부를 고친 뒤 검사에 넣습니다. */
function parseWith(edit: (raw: any) => void, profile?: "operation" | "demo") {
  const raw = structuredClone(rawFile());
  edit(raw);
  return parseConfig(raw, profile ? { profile } : {});
}

/* eslint-enable @typescript-eslint/no-explicit-any */

function problemKeys(run: () => unknown): string[] {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).keys;
  }
  throw new Error("실패해야 합니다");
}

function flatten(value: unknown, prefix = ""): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      for (const [path, leaf] of flatten(child, prefix ? `${prefix}.${key}` : key)) {
        out.set(path, leaf);
      }
    }
  } else {
    out.set(prefix, value);
  }
  return out;
}

// ---- 명세 01장 5 표 읽기 ----

interface SpecRow {
  key: string;
  /** 두 번째 칸. 값을 읽을 수 없는 행(없음, 다른 키와 같음 등)은 undefined */
  value: unknown;
  demoValue?: unknown;
}

function parseCell(cell: string): unknown {
  const text = cell.trim();
  const head = text.replace(/\s*\(.*$/, "").replace(/\s+`\[.*$/, "").trim();
  if (/^`?null`?$/.test(head)) return null;
  if (/^-?\d+(\.\d+)?$/.test(head)) return Number(head);
  const array = /^`(\[[\d\s,]+\])`$/.exec(head);
  if (array?.[1]) return JSON.parse(array[1]);
  const quoted = /^"(.+)"$/.exec(head);
  if (quoted?.[1]) return quoted[1];
  return undefined;
}

function readSpecRows(): SpecRow[] {
  const text = readFileSync(specPath, "utf8");
  const section = text.slice(text.indexOf("## 5. 설정값"), text.indexOf("## 6."));
  const rows: SpecRow[] = [];
  for (const line of section.split(/\r?\n/)) {
    // 본 표의 행만 읽습니다. 목록 안에 들여 쓴 표(예: "낙상 감지 민감도 묶음" 표의 묶음별 값)는 설정 키의 값이 아닙니다.
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").map((cell) => cell.trim());
    const keyCell = cells[1];
    const valueCell = cells[2];
    if (!keyCell || valueCell === undefined || !keyCell.startsWith("`")) continue;
    const keys = [...keyCell.matchAll(/`([a-z0-9_.*]+)`/g)].map((m) => m[1] as string);
    // `fall_sensitivity.presets.<묶음>.<구역>.<키>`처럼 자리 표시(`<…>`)로 쓴 행은 키 하나가 아니라 묶음 표를 가리키므로 건너뜁니다.
    // 그 밖에 키 모양이 아닌 행(오타 등)은 조용히 건너뛰지 않고 실패시킵니다.
    if (keys.length === 0) {
      if (keyCell.includes("<")) continue;
      throw new Error(`명세 01장 5 표에서 설정 키를 읽지 못한 행: ${keyCell}`);
    }
    if (keys.some((key) => key.startsWith("common."))) continue;
    if (keys.length === 2 && valueCell.includes(" / ")) {
      const values = valueCell.split(" / ").map(parseCell);
      keys.forEach((key, i) => rows.push({ key, value: values[i] }));
      continue;
    }
    const demo = /시연 프로필 ([\d.]+)/.exec(valueCell);
    const row: SpecRow = { key: keys[0] as string, value: parseCell(valueCell) };
    if (demo?.[1]) row.demoValue = Number(demo[1]);
    rows.push(row);
  }
  return rows;
}

// ---- 명세 01장 5 "낙상 감지 민감도 묶음" 표 읽기 (#673) ----
// 본 표의 `fall_sensitivity.presets.<묶음>.<구역>.<키>` 행은 자리 표시라 위 `readSpecRows`가 건너뜁니다.
// 그 대신 이 표(들여 쓴 표, 머리 칸에 묶음 이름)를 읽어 `fall_sensitivity.presets.<묶음>.<키>` → 값으로 폅니다.
// 파일의 `fall_sensitivity.presets.*` 키는 이 표와 키·값을 양쪽으로 대조하므로, 본 표 대조에서 빼도 검사가 약해지지 않습니다.
const PRESET_PREFIX = "fall_sensitivity.presets.";

function presetCell(cell: string): unknown {
  const text = cell.trim();
  if (text === "`true`") return true;
  if (text === "`false`") return false;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  throw new Error(`민감도 묶음 표의 값을 읽지 못함: ${text}`);
}

function readSpecPresetTable(): Map<string, unknown> {
  const text = readFileSync(specPath, "utf8");
  const section = text.slice(text.indexOf("**낙상 감지 민감도 묶음"), text.indexOf("## 6."));
  const lines = section.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("|"));
  const header = lines[0]?.split("|").map((cell) => cell.trim()) ?? [];
  // 머리 칸에서 묶음 이름(`sit` 등)을 읽어 칸 순서를 정합니다.
  const presetOfColumn = header.map((cell) => /`(sit|high|normal|low)`/.exec(cell)?.[1]);
  const out = new Map<string, unknown>();
  for (const line of lines.slice(2)) {
    const cells = line.split("|").map((cell) => cell.trim());
    const key = /^`([a-z0-9_.]+)`$/.exec(cells[1] ?? "")?.[1];
    if (!key) break; // 표가 끝남
    presetOfColumn.forEach((preset, i) => {
      if (preset) out.set(`${PRESET_PREFIX}${preset}.${key}`, presetCell(cells[i] ?? ""));
    });
  }
  return out;
}

// 파일에는 있고 명세 01장 5 표에는 아직 없는 키를 잠시 적어 두는 목록.
// `audit.*` 두 키는 명세 v0.19(PR #237)로 표에 올라왔습니다. 새 키를 명세보다 먼저 넣을 때만 여기에 적고,
// 표에 올라오면 지웁니다(아래 "표에 올라오면 뺀다" 테스트가 알려 줍니다).
// `help.cancel_grace_sec`: 도움 요청 취소 유예 5초(03 F-DET-05 4번, F-ESC-09 표). 명세 01장 5 표에 키가 없어 #170이 더했습니다.
// `shadow.*` 네 키(#612): 명세 v0.19는 이 키를 01장 5 표에 넣지 않고 3장 F-DET-02와 부록 C에 적었습니다
// ("설정 키는 1장 5 표에 넣지 않고 구현 이슈에서 설정 파일과 함께 넣음", README 갱신 기록). 표에 올라오면 지웁니다.
// `shadow.model_sha256`(#651)도 같은 이유로 3장 F-DET-02·6장 3-9·부록 C에만 있습니다.
const SPEC_PENDING_KEYS = new Set<string>([
  "shadow.record_threshold",
  "shadow.record_min_interval_sec",
  "shadow.record_max_per_day",
  "shadow.record_keep_day",
  "shadow.model_sha256",
  "help.cancel_grace_sec",
]);

// 명세 01장 5 표에는 있고 파일에는 아직 없는 키를 잠시 적어 두는 목록(위 목록의 반대 방향).
// 낙상 감지 민감도 두 키(`fall.require_lying`, `fall_sensitivity.default_preset`)는 #673이 파일에 넣어 지웠습니다.
const FILE_PENDING_KEYS = new Set<string>([]);

describe("설정 파일과 명세 01장 5 표", () => {
  const rows = readSpecRows();
  const operation = flatten(loadConfig({ profile: "operation" }));
  const demo = flatten(loadConfig({ profile: "demo" }));

  it("표를 읽었다 (키 100개 이상)", () => {
    expect(rows.length).toBeGreaterThan(100);
  });

  it("표의 모든 키가 파일에 있다", () => {
    const missing = rows
      .filter((row) => !row.key.endsWith(".*"))
      .filter((row) => !operation.has(row.key) && !FILE_PENDING_KEYS.has(row.key))
      .map((row) => row.key);
    expect(missing).toEqual([]);
  });

  it("파일 반영 대기 키가 파일에 들어오면 이 목록에서 뺀다", () => {
    expect([...FILE_PENDING_KEYS].filter((key) => operation.has(key))).toEqual([]);
  });

  it("파일의 모든 키가 표에 있다 (lying.*는 결정1126 3-2 표를 따름, 민감도 묶음 값은 아래 묶음 표와 대조, 명세 반영 대기 키 제외)", () => {
    const listed = new Set(rows.map((row) => row.key));
    const extra = [...operation.keys()].filter((key) => !key.startsWith("lying.") && !key.startsWith(PRESET_PREFIX) && !listed.has(key) && !SPEC_PENDING_KEYS.has(key));
    expect(extra).toEqual([]);
  });

  it("본 표에 민감도 묶음 자리 표시 행(`fall_sensitivity.presets.<묶음>.<구역>.<키>`)이 있다 (#673)", () => {
    const text = readFileSync(specPath, "utf8");
    expect(text).toContain("| `fall_sensitivity.presets.<묶음>.<구역>.<키>` |");
  });

  it("파일의 민감도 묶음 값이 묶음 표와 키·값 모두 같다 (네 묶음 × 일곱 키, #673)", () => {
    const table = readSpecPresetTable();
    expect(table.size).toBe(28);
    for (const profile of [operation, demo]) {
      const fromFile = new Map([...profile].filter(([key]) => key.startsWith(PRESET_PREFIX)));
      expect(Object.fromEntries(fromFile)).toEqual(Object.fromEntries(table));
    }
  });

  it("명세 반영 대기 키가 표에 올라오면 이 목록에서 뺀다", () => {
    const listed = new Set(rows.map((row) => row.key));
    expect([...SPEC_PENDING_KEYS].filter((key) => listed.has(key))).toEqual([]);
  });

  it("값이 표와 같다 (운영 프로필)", () => {
    const different = rows
      .filter((row) => row.value !== undefined && operation.has(row.key))
      .filter((row) => JSON.stringify(operation.get(row.key)) !== JSON.stringify(row.value))
      .map((row) => row.key);
    expect(different).toEqual([]);
  });

  it("표에 시연 프로필 값이 있으면 시연 프로필이 그 값이다", () => {
    const withDemo = rows.filter((row) => row.demoValue !== undefined);
    expect(withDemo.length).toBeGreaterThanOrEqual(6);
    const different = withDemo.filter((row) => demo.get(row.key) !== row.demoValue).map((row) => row.key);
    expect(different).toEqual([]);
  });

  it("값이 없다고 적힌 키는 null이다", () => {
    for (const key of ["auth.security_blocked_version", "auth.min_supported_version", "device.min_supported_app_version"]) {
      expect(operation.get(key)).toBeNull();
    }
  });
});

describe("영상 송출 화질 키 (F-LIVE-03 7번, 부록 B 365번, #1019)", () => {
  it("가로·세로·fps가 640·480·15다 (운영·시연 프로필 모두, 코드 상수에서 옮기기만 함)", () => {
    for (const profile of ["operation", "demo"] as const) {
      const { live } = loadConfig({ profile });
      expect([live.video_width, live.video_height, live.video_fps]).toEqual([640, 480, 15]);
    }
  });

  it("키가 빠지거나 0·음수·소수·문자이면 실패한다", () => {
    for (const key of ["video_width", "video_height", "video_fps"]) {
      expect(problemKeys(() => parseWith((raw) => { delete raw.common.live[key]; }))).toContain(`common.live.${key}`);
      for (const value of [0, -1, 1.5, "15"]) {
        expect(problemKeys(() => parseWith((raw) => { raw.common.live[key] = value; })), `${key}=${String(value)}`).toContain(`common.live.${key}`);
      }
    }
  });
});

describe("느려짐 뒤 송출 재개 지연 키 (F-DET-07, 부록 B 366번, #1017)", () => {
  it("live.stream_resume_hold_sec가 120초다 (운영·시연 프로필 모두)", () => {
    for (const profile of ["operation", "demo"] as const) {
      expect(loadConfig({ profile }).live.stream_resume_hold_sec).toBe(120);
    }
  });

  it("키가 빠지거나 0·음수·소수·문자이면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { delete raw.common.live.stream_resume_hold_sec; }))).toContain("common.live.stream_resume_hold_sec");
    for (const value of [0, -1, 1.5, "120"]) {
      expect(problemKeys(() => parseWith((raw) => { raw.common.live.stream_resume_hold_sec = value; })), String(value)).toContain("common.live.stream_resume_hold_sec");
    }
  });
});

describe("감사 로그 비상 기록 키 (#81, 보안 확인 12/9)", () => {
  it("명세의 값 2초와 10분이 들어 있다 (운영·시연 프로필 모두)", () => {
    for (const profile of ["operation", "demo"] as const) {
      const { audit } = loadConfig({ profile });
      expect(audit.fallback_save_timeout_sec).toBe(2);
      expect(audit.fallback_alert_interval_min).toBe(10);
    }
  });

  it("주석에 보안 확인 12/9라고 적혀 있다", () => {
    const text = readFileSync(defaultConfigPath(), "utf8");
    const lines = text.split(/\r?\n/).filter((l) => l.includes("fallback_save_timeout_sec:") || l.includes("fallback_alert_interval_min:") || l.includes("audit: #"));
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line).toContain("보안 확인 12/9");
      expect(line).toContain("#308 S12");
    }
  });

  it("키가 빠지거나 0·음수·소수·문자이면 실패한다", () => {
    for (const key of ["fallback_save_timeout_sec", "fallback_alert_interval_min"]) {
      expect(problemKeys(() => parseWith((raw) => { delete raw.common.audit[key]; }))).toContain(`common.audit.${key}`);
      for (const value of [0, -1, 1.5, "2"]) {
        expect(problemKeys(() => parseWith((raw) => { raw.common.audit[key] = value; })), `${key}=${String(value)}`).toContain(`common.audit.${key}`);
      }
    }
  });

  it("구역이 통째로 빠지거나 모르는 키가 있으면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { delete raw.common.audit; }))).toContain("common.audit");
    expect(problemKeys(() => parseWith((raw) => { raw.common.audit.fallback_retry_count = 3; }))).toContain("common.audit.fallback_retry_count");
  });

  it("프로필마다 다른 키가 아니라서 profiles 아래에 두면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { raw.profiles.demo.audit = { fallback_save_timeout_sec: 1 }; }))).toContain("profiles.demo.audit");
  });
});

describe("자세 분류의 관절 신뢰도 기준 (#540, F-DET-01)", () => {
  const key = "common.posture.min_landmark_confidence";

  it("설정 파일의 값이 0.5다 (운영·시연 프로필 모두)", () => {
    for (const profile of ["operation", "demo"] as const) {
      expect(loadConfig({ profile }).posture.min_landmark_confidence).toBe(0.5);
    }
  });

  it("0과 1은 받는다", () => {
    for (const value of [0, 1]) {
      expect(parseWith((raw) => { raw.common.posture.min_landmark_confidence = value; }).posture.min_landmark_confidence).toBe(value);
    }
  });

  it("키가 없거나 0보다 작거나 1보다 크거나 숫자가 아니면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { delete raw.common.posture.min_landmark_confidence; }))).toContain(key);
    for (const value of [-0.1, 1.1, "0.5", null, true, Number.NaN]) {
      expect(problemKeys(() => parseWith((raw) => { raw.common.posture.min_landmark_confidence = value; })), String(value)).toContain(key);
    }
  });
});

describe("119 보류 중 전원에게 닿지 않았을 때의 대기 시간 키 (#553, F-ESC-04)", () => {
  const key = "common.alert.call_hold_unreached_wait_sec";

  it("설정 파일의 값이 60이다 (운영·시연 프로필 모두)", () => {
    for (const profile of ["operation", "demo"] as const) {
      expect(loadConfig({ profile }).alert.call_hold_unreached_wait_sec).toBe(60);
    }
  });

  it("키가 없거나 0 이하이거나 정수가 아니거나 숫자가 아니면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { delete raw.common.alert.call_hold_unreached_wait_sec; }))).toContain(key);
    for (const value of [0, -1, 1.5, "60", null, true, Number.NaN]) {
      expect(problemKeys(() => parseWith((raw) => { raw.common.alert.call_hold_unreached_wait_sec = value; })), String(value)).toContain(key);
    }
  });
});

describe("갱신 토큰 재사용 유예와 최장 세션 키 (#640, F-AUTH-04, 부록 B 335번)", () => {
  it("설정 파일의 값이 30초·30일이다 (운영·시연 프로필 모두)", () => {
    for (const profile of ["operation", "demo"] as const) {
      const { auth } = loadConfig({ profile });
      expect(auth.refresh_reuse_grace_sec).toBe(30);
      expect(auth.session_max_day).toBe(30);
    }
  });

  it("주석에 [제안]과 보안 확인 전이라고 적혀 있다", () => {
    const text = readFileSync(defaultConfigPath(), "utf8");
    for (const name of ["refresh_reuse_grace_sec:", "session_max_day:"]) {
      const line = text.split(/\r?\n/).find((l) => l.includes(name)) ?? "";
      expect(line, name).toContain("[제안]");
      expect(line, name).toContain("보안 확인 전");
    }
  });

  it("키가 없거나 0 이하이거나 정수가 아니거나 숫자가 아니면 실패한다", () => {
    for (const name of ["refresh_reuse_grace_sec", "session_max_day"] as const) {
      const key = `common.auth.${name}`;
      expect(problemKeys(() => parseWith((raw) => { delete raw.common.auth[name]; }))).toContain(key);
      for (const value of [0, -1, 1.5, "30", null, true, Number.NaN]) {
        expect(problemKeys(() => parseWith((raw) => { raw.common.auth[name] = value; })), `${name} ${String(value)}`).toContain(key);
      }
    }
  });
});

describe("섀도 낙상 기록 전용 메시지 키 (#612, F-DET-02, 부록 C)", () => {
  const expected = { record_threshold: 0.58, record_min_interval_sec: 300, record_max_per_day: 20, record_keep_day: 30, model_sha256: "79dbad8656aceb17cd4b8f00fafadab1ae2a077179c2d75177dac215a5e06116" };

  it("설정 파일에 출발값 네 개와 인프라가 올린 모델 해시(#634·#805)가 있다 (운영·시연 프로필 모두)", () => {
    for (const profile of ["operation", "demo"] as const) {
      expect(loadConfig({ profile }).shadow).toEqual(expected);
    }
  });

  it("주석에 [제안]과 보안 확인 전이라고 적혀 있다", () => {
    const text = readFileSync(defaultConfigPath(), "utf8");
    const line = text.split(/\r?\n/).find((l) => l.includes("shadow: #")) ?? "";
    expect(line).toContain("[제안]");
    expect(line).toContain("보안 확인 전");
  });

  it("키가 빠지거나 정수 키가 0·음수·소수·문자이면 실패한다", () => {
    for (const name of Object.keys(expected)) {
      expect(problemKeys(() => parseWith((raw) => { delete raw.common.shadow[name]; }))).toContain(`common.shadow.${name}`);
    }
    for (const name of ["record_min_interval_sec", "record_max_per_day", "record_keep_day"]) {
      for (const value of [0, -1, 1.5, "30", null, true]) {
        expect(problemKeys(() => parseWith((raw) => { raw.common.shadow[name] = value; })), `${name}=${String(value)}`).toContain(`common.shadow.${name}`);
      }
    }
  });

  it("기준값은 0보다 크고 1 이하만 받는다(모델 점수 0~1)", () => {
    for (const value of [0, -0.1, 1.01, "0.58", null]) {
      expect(problemKeys(() => parseWith((raw) => { raw.common.shadow.record_threshold = value; })), String(value)).toContain("common.shadow.record_threshold");
    }
    for (const value of [0.01, 1]) {
      expect(parseWith((raw) => { raw.common.shadow.record_threshold = value; }).shadow.record_threshold).toBe(value);
    }
  });

  it("모델 해시는 null 또는 16진수 소문자 64자만 받는다 (#651)", () => {
    const sha = "0123456789abcdef".repeat(4);
    expect(parseWith((raw) => { raw.common.shadow.model_sha256 = sha; }).shadow.model_sha256).toBe(sha);
    expect(parseWith((raw) => { raw.common.shadow.model_sha256 = null; }).shadow.model_sha256).toBeNull();
    for (const value of [sha.toUpperCase(), sha.slice(0, 63), `${sha}0`, sha.slice(0, 12), "", `${sha.slice(0, 63)}g`, 1, true]) {
      expect(problemKeys(() => parseWith((raw) => { raw.common.shadow.model_sha256 = value; })), String(value)).toContain("common.shadow.model_sha256");
    }
    expect(problemKeys(() => parseWith((raw) => { delete raw.common.shadow.model_sha256; }))).toContain("common.shadow.model_sha256");
  });

  it("구역이 통째로 빠지거나 모르는 키가 있거나 profiles 아래에 두면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { delete raw.common.shadow; }))).toContain("common.shadow");
    expect(problemKeys(() => parseWith((raw) => { raw.common.shadow.record_extra = 1; })).length).toBeGreaterThan(0);
    expect(problemKeys(() => parseWith((raw) => { raw.profiles.operation.shadow = { record_keep_day: 7 }; })).length).toBeGreaterThan(0);
  });
});

describe("사건 직전 10초 좌표의 최장 보관 키 (#639, 7장 6, 부록 B 330번)", () => {
  it("설정 파일의 값이 90이다 (운영·시연 프로필 모두)", () => {
    for (const profile of ["operation", "demo"] as const) {
      expect(loadConfig({ profile }).retention.clip_max_after_close_day).toBe(90);
    }
  });

  it("주석에 [제안]과 보안 확인 전이라고 적혀 있다", () => {
    const text = readFileSync(defaultConfigPath(), "utf8");
    const line = text.split(/\r?\n/).find((l) => l.includes("clip_max_after_close_day:")) ?? "";
    expect(line).toContain("[제안]");
    expect(line).toContain("보안 확인 전");
  });

  it("키가 빠지거나 0·음수·소수·문자이면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { delete raw.common.retention.clip_max_after_close_day; }))).toContain("common.retention.clip_max_after_close_day");
    for (const value of [0, -1, 1.5, "90", null, true]) {
      expect(problemKeys(() => parseWith((raw) => { raw.common.retention.clip_max_after_close_day = value; })), String(value)).toContain("common.retention.clip_max_after_close_day");
    }
  });

  it("retention.clip_after_report_day보다 짧으면 실패하고, 같으면 받는다", () => {
    expect(problemKeys(() => parseWith((raw) => { raw.common.retention.clip_max_after_close_day = raw.common.retention.clip_after_report_day - 1; })).join(",")).toContain("clip_max_after_close_day");
    expect(parseWith((raw) => { raw.common.retention.clip_max_after_close_day = raw.common.retention.clip_after_report_day; }).retention.clip_max_after_close_day).toBe(30);
  });
});

describe("보고서 메일 하루 상한과 사건 보고서 몫 (T-41, #901, 부록 B 359번)", () => {
  it("설정 파일의 값이 200과 20이다", () => {
    const { report } = loadConfig();
    expect([report.mail_daily_limit, report.mail_incident_reserve]).toEqual([200, 20]);
  });

  it("상한은 0·음수·소수이면 실패하고, 몫은 0을 받는다", () => {
    for (const value of [0, -1, 1.5]) {
      expect(problemKeys(() => parseWith((raw) => { raw.common.report.mail_daily_limit = value; })), String(value)).toContain("common.report.mail_daily_limit");
    }
    expect(parseWith((raw) => { raw.common.report.mail_incident_reserve = 0; }).report.mail_incident_reserve).toBe(0);
  });

  it("몫이 상한과 같거나 크면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { raw.common.report.mail_incident_reserve = raw.common.report.mail_daily_limit; })).join(",")).toContain("mail_incident_reserve");
  });
});

describe("지운 키와 확정값", () => {
  const keys = new Set(flatten(loadConfig()).keys());

  it("지운 키가 파일에 없다", () => {
    for (const key of ["alert.delayed_push_ttl_sec", "alert.realert_max_count", "lying.confirm_realert_count", "alert.realert_interval_sec"]) {
      expect(keys.has(key)).toBe(false);
    }
  });

  it("fall.score_threshold에 임시값 70이 있다", () => {
    expect(loadConfig().fall.score_threshold).toBe(70);
  });

  it("값 변경: push_ttl 60, 일일 배치 10:00, 상한 사용 안 함", () => {
    const config = loadConfig({ profile: "operation" });
    expect(config.alert.push_ttl_sec).toBe(60);
    expect(config.report.daily_batch_time).toBe("10:00");
    expect(config.alert.escalation_hard_limit_sec).toBeNull();
  });

  it("alert.stale_message_min 주석이 새 뜻이다", () => {
    const text = readFileSync(defaultConfigPath(), "utf8");
    const line = text.split(/\r?\n/).find((l) => l.includes("stale_message_min:")) ?? "";
    expect(line).toContain("다음 단계로 넘기지 않고");
  });
});

describe("프로필", () => {
  it("파일의 profile 값으로 고른다", () => {
    const raw = rawFile();
    expect(parseConfig({ ...raw, profile: "demo" }).alert.read_timeout_sec).toBe(raw.profiles.demo.alert.read_timeout_sec);
    expect(parseConfig({ ...raw, profile: "operation" }).alert.read_timeout_sec).toBe(raw.profiles.operation.alert.read_timeout_sec);
  });

  it("적용한 프로필 이름을 값과 함께 돌려준다 (#198)", () => {
    const raw = rawFile();
    const applied = parseAppliedConfig({ ...raw, profile: "demo" });
    expect(applied.profile).toBe("demo");
    expect(applied.config).toEqual(parseConfig({ ...raw, profile: "demo" }));
    // 시험용으로 프로필을 넘기면 파일의 값이 아니라 넘긴 프로필입니다.
    expect(parseAppliedConfig({ ...raw, profile: "demo" }, { profile: "operation" }).profile).toBe("operation");
    expect(loadAppliedConfig().profile).toBe(raw.profile);
    expect(loadAppliedConfig().config).toEqual(loadConfig());
  });

  it.each(["operation", "demo"] as const)("%s: 합친 값이 파일의 공통 값에 그 프로필 값을 덮은 것과 키 하나까지 같다 (#198)", (profile) => {
    const raw = rawFile();
    const expected: Record<string, Record<string, unknown>> = {};
    for (const [section, values] of Object.entries(raw.common)) expected[section] = { ...(values as object) };
    for (const [section, values] of Object.entries(raw.profiles[profile])) expected[section] = { ...expected[section], ...(values as object) };
    expect(loadAppliedConfig({ profile }).config).toEqual(expected);
  });

  it("시연 프로필은 알림 체인 타이머가 운영보다 길지 않다", () => {
    const op = loadConfig({ profile: "operation" }).alert;
    const dm = loadConfig({ profile: "demo" }).alert;
    for (const key of ["read_timeout_sec", "action_timeout_sec", "recheck_sec", "push_ttl_sec"] as const) {
      expect(dm[key]).toBeLessThanOrEqual(op[key]);
    }
  });

  it("시연 프로필은 1차 20초 → 2차 20초 → 재확인 10초 → 119(모의)이고 푸시 유효시간은 확인 대기와 같다 (12/23 사용자 결정, #1164, 부록 B 388번)", () => {
    const dm = loadConfig({ profile: "demo" }).alert;
    expect(dm.read_timeout_sec).toBe(20);
    expect(dm.action_timeout_sec).toBe(30);
    expect(dm.recheck_sec).toBe(10);
    expect(dm.push_ttl_sec).toBe(20);
  });

  it("자동 신고 상한은 프로필 키다. 운영은 5·5 그대로, 시연만 50·20 (#1164)", () => {
    const op = loadConfig({ profile: "operation" }).alert;
    const dm = loadConfig({ profile: "demo" }).alert;
    expect([op.emergency_call_max_per_day, op.system_call_max_count]).toEqual([5, 5]);
    expect([dm.emergency_call_max_per_day, dm.system_call_max_count]).toEqual([50, 20]);
    expect(problemKeys(() => parseWith((raw) => { raw.common.alert.emergency_call_max_per_day = 5; }))).toContain("common.alert.emergency_call_max_per_day");
  });

  it("묶음이 생겨 공통값은 두 프로필 모두 '보통' 값이고, 설정 받는 주기는 5분 그대로다 (#669 되돌림, #673)", () => {
    for (const profile of ["operation", "demo"] as const) {
      const c = loadConfig({ profile });
      expect(c.fall.hip_drop_window_sec).toBe(0.5);
      expect(c.fall.hip_drop_ratio).toBe(0.3);
      expect(c.fall.torso_change_window_sec).toBe(1.0);
      expect(c.fall.torso_change_deg).toBe(50);
      expect(c.fall.still_after_lying_sec).toBe(30);
      expect(c.alert.still_confirm_sec).toBe(30);
      expect(c.fall.require_lying).toBe(true);
      expect(c.device.config_poll_min).toBe(5);
      expect(c.lying.torso_angle_deg).toBe(60);
      // 공통값은 '보통' 묶음과 같아서, 묶음을 덮기 전·후의 감지 값이 같습니다.
      expect(applyFallSensitivityPreset(c, "normal")).toEqual(c);
    }
  });

  it("운영 서버 시연을 위해 파일의 프로필이 demo다 (#662, 실제 서비스 전 operation으로 되돌림)", () => {
    expect(rawFile().profile).toBe("demo");
    expect(loadAppliedConfig().profile).toBe("demo");
  });

  it("프로필마다 다른 키를 common에 두면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { raw.common.alert.read_timeout_sec = 60; }))).toContain("common.alert.read_timeout_sec");
    expect(problemKeys(() => parseWith((raw) => { raw.common.alert.still_confirm_sec = 30; }))).toContain("common.alert.still_confirm_sec");
    expect(problemKeys(() => parseWith((raw) => { raw.common.fall.still_after_lying_sec = 30; }))).toContain("common.fall.still_after_lying_sec");
  });

  it("무동작 시간 키가 한 프로필에서 빠지면 실패한다 (#662)", () => {
    expect(problemKeys(() => parseWith((raw) => { delete raw.profiles.operation.fall.still_after_lying_sec; }))).toContain("profiles.operation.fall.still_after_lying_sec");
    expect(problemKeys(() => parseWith((raw) => { delete raw.profiles.demo.alert.still_confirm_sec; }))).toContain("profiles.demo.alert.still_confirm_sec");
  });

  it("한 프로필에서 키가 빠지면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { delete raw.profiles.demo.ai.min_train_samples; }))).toContain("profiles.demo.ai.min_train_samples");
  });

  it("판단 보조 학습 키(ai.*)가 하나라도 빠지면 실패한다 (#202, 인프라 학습 Job도 이 키를 읽음)", () => {
    for (const key of ["retrain_interval_day", "min_eval_per_label", "max_dangerous_miss_rate"]) {
      expect(problemKeys(() => parseWith((raw) => { delete raw.common.ai[key]; })), `common.ai.${key}`).toContain(`common.ai.${key}`);
    }
    for (const profile of ["operation", "demo"] as const) {
      for (const key of ["min_train_samples", "min_samples_per_label"]) {
        const path = `profiles.${profile}.ai.${key}`;
        expect(problemKeys(() => parseWith((raw) => { delete raw.profiles[profile].ai[key]; }, profile)), path).toContain(path);
      }
    }
  });

  it("판단 보조 학습 키의 값은 이슈 #202와 같다 (운영 200·20, 시연 20·5)", () => {
    const raw = rawFile();
    expect(raw.common.ai).toMatchObject({ retrain_interval_day: 7, min_eval_per_label: 10, max_dangerous_miss_rate: 0.05 });
    expect(raw.profiles.operation.ai).toEqual({ min_train_samples: 200, min_samples_per_label: 20 });
    expect(raw.profiles.demo.ai).toEqual({ min_train_samples: 20, min_samples_per_label: 5 });
  });

  it("모르는 프로필 이름은 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { raw.profile = "prod"; }))).toContain("profile");
  });
});

describe("검사", () => {
  it("키가 빠지면 실패하고 어떤 키인지 알려 준다", () => {
    const keys = problemKeys(() => parseWith((raw) => { delete raw.common.alert.sweep_interval_sec; }));
    expect(keys).toEqual(["common.alert.sweep_interval_sec"]);
  });

  it("구역이 통째로 빠져도 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { delete raw.common.chat; }))).toContain("common.chat");
  });

  it("모르는 키는 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { raw.common.alert.realert_max_count = 3; }))).toContain("common.alert.realert_max_count");
  });

  it("범위를 벗어난 값은 실패한다", () => {
    const cases: [string, string, unknown][] = [
      ["alert", "sweep_interval_sec", 0],
      ["alert", "sweep_interval_sec", -1],
      ["alert", "push_fail_rate_pct", 101],
      ["fall", "score_threshold", 0],
      ["fall", "score_threshold", 101],
      ["fall", "score_threshold", null],
      ["fall", "hip_drop_ratio", 1.5],
      ["device", "low_battery_pct", 0],
      ["device", "dark_luma_threshold", 256],
      ["lying", "still_move_ratio", 0],
      ["ai", "max_dangerous_miss_rate", 2],
      ["auth", "access_token_ttl_min", 1.5],
      ["report", "daily_batch_time", "25:00"],
      ["report", "daily_batch_time", "9:00"],
    ];
    for (const [section, key, value] of cases) {
      const found = problemKeys(() => parseWith((raw) => { raw.common[section][key] = value; }));
      expect(found, `${section}.${key}=${String(value)}`).toContain(`common.${section}.${key}`);
    }
  });

  it("숫자 자리에 문자가 오면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { raw.common.alert.fcm_timeout_sec = "5"; }))).toContain("common.alert.fcm_timeout_sec");
  });

  it("실패 메시지에 값을 적지 않는다", () => {
    try {
      parseWith((raw) => { raw.common.auth.min_supported_version = 123456789; });
      throw new Error("실패해야 합니다");
    } catch (error) {
      expect((error as Error).message).toContain("auth.min_supported_version");
      expect((error as Error).message).not.toContain("123456789");
    }
  });

  it("alert.send_retry_delays_sec 길이가 재시도 횟수와 맞지 않으면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { raw.common.alert.send_retry_delays_sec = [2]; }))).toContain("alert.send_retry_delays_sec");
    expect(problemKeys(() => parseWith((raw) => { raw.common.alert.send_retry_count = 5; }))).toContain("alert.send_retry_delays_sec");
    expect(parseWith((raw) => { raw.common.alert.send_retry_count = 4; raw.common.alert.send_retry_delays_sec = [2, 5, 10]; }).alert.send_retry_count).toBe(4);
  });

  it("SQS 발행 제한시간이 재발송 기준보다 짧지 않으면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { raw.common.outbox.publish_timeout_sec = 5; }))).toContain("outbox.publish_timeout_sec");
  });

  it("발열 fps 단계가 추론 fps보다 낮고 줄어들지 않으면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { raw.common.device.thermal_fps_steps = [10, 12]; }))).toContain("device.thermal_fps_steps");
    expect(problemKeys(() => parseWith((raw) => { raw.common.device.thermal_fps_steps = [20]; }))).toContain("device.thermal_fps_steps");
  });

  it("비어 있어도 되는 키는 null과 문자열을 받는다", () => {
    const config = parseWith((raw) => { raw.common.auth.min_supported_version = "1.2.0"; });
    expect(config.auth.min_supported_version).toBe("1.2.0");
  });
});

describe("파일 읽기", () => {
  it("기본 경로는 저장소의 config/detection.yaml이다", () => {
    expect(defaultConfigPath({})).toBe(resolve(root, "config/detection.yaml"));
  });

  it("DETECTION_CONFIG_PATH가 있으면 그 경로를 쓴다", () => {
    // 절대 경로는 운영체제마다 모양이 다릅니다(Windows는 `D:\tmp\x.yaml`). 그 운영체제의 절대 경로로 확인합니다.
    const absolute = join(tmpdir(), "x.yaml");
    expect(isAbsolute(absolute)).toBe(true);
    expect(defaultConfigPath({ DETECTION_CONFIG_PATH: absolute })).toBe(absolute);
  });

  it("DETECTION_CONFIG_PATH가 상대 경로면 현재 작업 폴더 기준 절대 경로로 바꾼다", () => {
    expect(defaultConfigPath({ DETECTION_CONFIG_PATH: "x.yaml" })).toBe(resolve(process.cwd(), "x.yaml"));
  });

  it("파일이 없으면 ConfigError다", () => {
    expect(problemKeys(() => loadConfig({ path: "/no/such/detection.yaml" }))).toEqual(["(파일)"]);
  });

  it("실제 설정 파일이 검사를 통과한다", () => {
    expect(() => loadConfig()).not.toThrow();
  });
});

describe("기동 때 검사", () => {
  it("키가 하나 빠진 파일이면 던지고, 어떤 키인지 로그에 남기며, 값은 남기지 않는다", () => {
    const text = readFileSync(defaultConfigPath(), "utf8").replace(/^ {4}sweep_interval_sec:.*\r?\n/m, "");
    const path = join(mkdtempSync(join(tmpdir(), "cfg-")), "detection.yaml");
    writeFileSync(path, text);
    const logs: { msg: string; fields: Record<string, unknown> | undefined }[] = [];
    const logger = { error: (msg: string, fields?: Record<string, unknown>) => logs.push({ msg, fields }) };
    expect(() => loadConfigForStartup(logger, { path })).toThrow(ConfigError);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.fields?.keys).toEqual(["common.alert.sweep_interval_sec"]);
  });

  it("정상 파일이면 설정을 돌려주고 로그를 남기지 않는다", () => {
    const logs: string[] = [];
    const config = loadConfigForStartup({ error: (msg) => logs.push(msg) });
    expect(config.alert.send_retry_count).toBe(3);
    expect(logs).toEqual([]);
  });

  it("프로필 이름을 함께 돌려주는 기동 함수도 같은 로그를 남기고 던진다 (#198)", () => {
    const text = readFileSync(defaultConfigPath(), "utf8").replace(/^ {4}sweep_interval_sec:.*\r?\n/m, "");
    const path = join(mkdtempSync(join(tmpdir(), "cfg-")), "detection.yaml");
    writeFileSync(path, text);
    const logs: { msg: string; fields: Record<string, unknown> | undefined }[] = [];
    const logger = { error: (msg: string, fields?: Record<string, unknown>) => logs.push({ msg, fields }) };
    expect(() => loadAppliedConfigForStartup(logger, { path })).toThrow(ConfigError);
    expect(logs[0]?.fields?.keys).toEqual(["common.alert.sweep_interval_sec"]);
    const applied = loadAppliedConfigForStartup(logger);
    expect(applied.profile).toBe(rawFile().profile);
    expect(applied.config).toEqual(loadConfigForStartup(logger));
    expect(logs).toHaveLength(1);
  });
});

describe("낙상 감지 민감도 묶음 (F-ADM-04, 부록 B 327번, #673)", () => {
  it("처음 값은 normal이고 sit만 require_lying이 false다", () => {
    const { fall_sensitivity: fs } = loadConfig();
    expect(fs.default_preset).toBe("normal");
    expect(fs.presets.sit.fall.require_lying).toBe(false);
    for (const preset of ["high", "normal", "low"] as const) expect(fs.presets[preset].fall.require_lying).toBe(true);
  });

  it("처음 값을 sit(시연 전용)으로 두거나 네 묶음 밖의 이름이면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { raw.common.fall_sensitivity.default_preset = "sit"; }))).toEqual(["fall_sensitivity.default_preset"]);
    expect(problemKeys(() => parseWith((raw) => { raw.common.fall_sensitivity.default_preset = "max"; }))).toContain("common.fall_sensitivity.default_preset");
  });

  it("묶음이 빠지거나 모르는 묶음이 있으면 실패한다", () => {
    expect(problemKeys(() => parseWith((raw) => { delete raw.common.fall_sensitivity.presets.low; }))).toContain("common.fall_sensitivity.presets.low");
    expect(problemKeys(() => parseWith((raw) => { raw.common.fall_sensitivity.presets.max = raw.common.fall_sensitivity.presets.high; }))).toContain("common.fall_sensitivity.presets.max");
  });

  it("묶음마다 일곱 키가 모두 있어야 하고, 묶음 밖의 키는 둘 수 없다", () => {
    for (const [section, keys] of Object.entries(FALL_SENSITIVITY_KEYS)) {
      for (const key of keys) {
        expect(problemKeys(() => parseWith((raw) => { delete raw.common.fall_sensitivity.presets.high[section][key]; }))).toContain(`common.fall_sensitivity.presets.high.${section}.${key}`);
      }
    }
    expect(problemKeys(() => parseWith((raw) => { raw.common.fall_sensitivity.presets.high.lying = { torso_angle_deg: 50 }; }))).toContain("common.fall_sensitivity.presets.high.lying");
    expect(problemKeys(() => parseWith((raw) => { raw.common.fall_sensitivity.presets.high.fall.score_threshold = 50; }))).toContain("common.fall_sensitivity.presets.high.fall.score_threshold");
  });

  it("묶음 값의 범위는 덮을 키의 범위와 같다", () => {
    for (const [section, key, value] of [
      ["fall", "hip_drop_ratio", 1.5],
      ["fall", "hip_drop_window_sec", 0],
      ["fall", "torso_change_deg", 40.5],
      ["fall", "still_after_lying_sec", -1],
      ["fall", "require_lying", "false"],
      ["alert", "still_confirm_sec", 0],
    ] as const) {
      expect(problemKeys(() => parseWith((raw) => { raw.common.fall_sensitivity.presets.normal[section][key] = value; })), `${section}.${key}`).toContain(`common.fall_sensitivity.presets.normal.${section}.${key}`);
    }
    expect(problemKeys(() => parseWith((raw) => { raw.common.fall.require_lying = "true"; }))).toContain("common.fall.require_lying");
  });

  it("묶음을 덮으면 일곱 키만 바뀌고 나머지(lying.torso_angle_deg 등)는 그대로다", () => {
    for (const profile of ["operation", "demo"] as const) {
      const base = loadConfig({ profile });
      for (const preset of ["sit", "high", "normal", "low"] as const) {
        const merged = applyFallSensitivityPreset(base, preset);
        const values = base.fall_sensitivity.presets[preset];
        expect(merged.fall).toEqual({ ...base.fall, ...values.fall });
        expect(merged.alert).toEqual({ ...base.alert, still_confirm_sec: values.alert.still_confirm_sec });
        expect(merged.lying).toBe(base.lying);
        for (const section of Object.keys(base) as (keyof typeof base)[]) {
          if (section !== "fall" && section !== "alert") expect(merged[section], section).toBe(base[section]);
        }
      }
      // 입력은 바꾸지 않습니다.
      expect(base).toEqual(loadConfig({ profile }));
    }
  });
});
