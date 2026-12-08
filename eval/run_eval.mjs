// eval/inputs/ 9건을 API로 올려 eval/expected/ 와 필드별로 비교한다 (이슈 #152 중간발표 범위 8번).
// 서버(api)와 워커가 떠 있어야 한다. LLM은 워커의 LLM_PROVIDER 설정(mock 또는 로컬 Ollama 등)을 쓴다.
// 통과 기준이 아니라 일치 건수를 보는 도구다. recipientCode·recipientName·careWorkerName은 서버가 채운 값이라 비교하지 않는다.
//
// 실행: EVAL_LOGIN_ID=… EVAL_PASSWORD=… node eval/run_eval.mjs
// 환경변수(비밀번호는 명령줄에 쓰지 말고 환경변수로만 넘긴다):
//   EVAL_API_URL      기본 http://localhost:3000/api/v1
//   EVAL_LOGIN_ID     생활지원사 로그인 ID
//   EVAL_PASSWORD     그 비밀번호
//   EVAL_RECIPIENT_ID 올릴 대상자 ID (없으면 GET /recipients 의 첫 대상자)
//   EVAL_TIMEOUT_SEC  문서 하나를 기다리는 시간. 기본 180
//   EVAL_CASES        쉼표로 나눈 번호만 돌리기 (예: N01,A02)
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const API = (process.env.EVAL_API_URL ?? "http://localhost:3000/api/v1").replace(/\/+$/, "");
const TIMEOUT_MS = Number(process.env.EVAL_TIMEOUT_SEC ?? 180) * 1000;
const SERVER_FILLED = new Set(["recipientCode", "recipientName", "careWorkerName"]);

/** 메모는 줄바꿈과 공백 차이를 무시한다(eval/README 채점 시 주의). */
const squash = (value) => String(value ?? "").replace(/\s+/g, "");

/** 기대 JSON(record·review)과 응답(fields·review)을 필드별로 비교한다. 서버가 채운 칸은 제외한다. */
export function compareCase(expected, actual) {
  const diffs = [];
  let compared = 0;
  for (const [field, want] of Object.entries(expected.record)) {
    if (SERVER_FILLED.has(field)) continue;
    compared += 1;
    const got = actual.fields?.[field] ?? null;
    const same = field === "memo" ? squash(got) === squash(want) : JSON.stringify(got) === JSON.stringify(want ?? null);
    if (!same) diffs.push({ field, want: want ?? null, got });
  }
  const sortJson = (list) => JSON.stringify([...list].sort());
  const wantMissing = expected.review.missing;
  const gotMissing = actual.review?.missing ?? [];
  compared += 1;
  if (sortJson(wantMissing) !== sortJson(gotMissing)) diffs.push({ field: "review.missing", want: wantMissing, got: gotMissing });
  const wantAmbiguous = expected.review.ambiguous.map((item) => item.field);
  const gotAmbiguous = (actual.review?.ambiguous ?? []).map((item) => item.field);
  compared += 1;
  if (sortJson(wantAmbiguous) !== sortJson(gotAmbiguous)) diffs.push({ field: "review.ambiguous", want: wantAmbiguous, got: gotAmbiguous });
  return { compared, diffs };
}

async function request(method, path, { token, body, headers } = {}) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body && !(body instanceof FormData) ? { "content-type": "application/json" } : {}), ...headers },
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, json: await response.json().catch(() => null) };
}

async function main() {
  const loginId = process.env.EVAL_LOGIN_ID;
  const password = process.env.EVAL_PASSWORD;
  if (!loginId || !password) {
    console.error("EVAL_LOGIN_ID와 EVAL_PASSWORD 환경변수가 필요합니다.");
    process.exit(2);
  }
  const login = await request("POST", "/auth/sessions", { body: { loginId, password, clientType: "CARE_APP" } });
  const token = login.json?.data?.accessToken;
  if (!token) {
    console.error(`로그인에 실패했습니다 (HTTP ${login.status}, ${login.json?.error?.code ?? "?"})`);
    process.exit(2);
  }
  let recipientId = process.env.EVAL_RECIPIENT_ID;
  if (!recipientId) {
    const list = await request("GET", "/recipients?limit=1", { token });
    recipientId = list.json?.data?.[0]?.id;
  }
  if (!recipientId) {
    console.error("올릴 대상자를 찾지 못했습니다. EVAL_RECIPIENT_ID를 넘겨 주세요.");
    process.exit(2);
  }

  const only = process.env.EVAL_CASES?.split(",").map((item) => item.trim());
  const ids = readdirSync(join(ROOT, "inputs"))
    .filter((name) => name.endsWith(".pdf"))
    .map((name) => name.replace(/\.pdf$/, ""))
    .filter((id) => !only || only.includes(id))
    .sort();

  let matched = 0;
  const rows = [];
  for (const id of ids) {
    const expected = JSON.parse(readFileSync(join(ROOT, "expected", `${id}.json`), "utf8"));
    const form = new FormData();
    form.append("recipientId", recipientId);
    form.append("file", new Blob([readFileSync(join(ROOT, "inputs", `${id}.pdf`))], { type: "application/pdf" }), `${id}.pdf`);
    const uploaded = await request("POST", "/documents", { token, body: form });
    if (uploaded.status !== 202) {
      rows.push({ id, result: `업로드 실패 (HTTP ${uploaded.status}, ${uploaded.json?.error?.code ?? "?"})`, diffs: [] });
      continue;
    }
    const documentId = uploaded.json.data.documentId;
    const started = Date.now();
    let detail;
    while (Date.now() - started < TIMEOUT_MS) {
      detail = (await request("GET", `/documents/${documentId}`, { token })).json?.data;
      if (detail && (detail.status === "EXTRACTED" || detail.status === "FAILED")) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (!detail || detail.status !== "EXTRACTED") {
      rows.push({ id, result: `추출 안 됨 (${detail?.status ?? "시간 초과"}${detail?.failReason ? `: ${detail.failReason}` : ""})`, diffs: [] });
      continue;
    }
    const { compared, diffs } = compareCase(expected, detail);
    if (diffs.length === 0) matched += 1;
    rows.push({ id, result: diffs.length === 0 ? `일치 (${compared}칸)` : `${diffs.length}칸 다름 / ${compared}칸`, diffs, seconds: Math.round((Date.now() - started) / 1000) });
  }

  console.log("\n| 번호 | 결과 | 걸린 시간 |\n|---|---|---|");
  for (const row of rows) console.log(`| ${row.id} | ${row.result} | ${row.seconds ?? "-"}초 |`);
  for (const row of rows.filter((item) => item.diffs.length > 0)) {
    console.log(`\n${row.id} 다른 칸`);
    for (const diff of row.diffs) console.log(`  - ${diff.field}: 기대 ${JSON.stringify(diff.want)} / 실제 ${JSON.stringify(diff.got)}`);
  }
  console.log(`\n전체 일치 ${matched}/${ids.length}건 (통과 기준 아님, 참고용)`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
