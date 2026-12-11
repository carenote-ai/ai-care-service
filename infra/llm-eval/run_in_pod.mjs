// worker-regular pod 안에서 실행. stdin으로 {cases:[{id,pdf(base64),expected}], repeat} 를 받아
// 운영과 같은 코드(PDF 글자 읽기 → 가명 처리 → LLM → 스키마 검사, 최대 2회)로 추출하고 결과를 JSON으로 출력한다.
// DB·S3에 쓰지 않는다.
import {
  readPdfText, aliasesFor, replaceNames, maskLabeledNames, restoreNames,
  createOpenAiLlm, EXTRACTION_SYSTEM_PROMPT, buildExtractionUserPrompt, validateExtractionOutput,
} from "/app/node_modules/@ai-care/shared/dist/documents/index.js";

const input = JSON.parse(await new Response(process.stdin).text());
const llm = createOpenAiLlm({ baseUrl: process.env.LLM_BASE_URL, apiKey: process.env.LLM_API_KEY, model: process.env.LLM_MODEL, timeoutSec: 180 });
const runs = [];
for (let r = 1; r <= input.repeat; r += 1) {
  for (const c of input.cases) {
    const { text } = await readPdfText(new Uint8Array(Buffer.from(c.pdf, "base64")));
    const aliases = aliasesFor({ recipientName: c.expected.record.recipientName, careWorkerName: c.expected.record.careWorkerName });
    const text2 = maskLabeledNames(replaceNames(text, aliases));
    const attempts = [];
    let output = null;
    for (let a = 0; a < 2 && !output; a += 1) {
      const t = Date.now();
      try {
        const done = await llm.complete({ task: "DOCUMENT_EXTRACT", system: EXTRACTION_SYSTEM_PROMPT, user: buildExtractionUserPrompt(text2) });
        output = validateExtractionOutput(done.content);
        attempts.push({ model: done.model, ms: Date.now() - t, valid: !!output, raw: output ? undefined : done.content.slice(0, 1500) });
      } catch (e) {
        attempts.push({ model: null, ms: Date.now() - t, valid: false, error: String(e?.message ?? e).slice(0, 300) });
      }
    }
    if (output?.record?.memo) output.record.memo = restoreNames(output.record.memo, aliases);
    runs.push({ id: c.id, repeat: r, attempts, output });
    process.stderr.write(`${c.id}#${r} ${attempts.map((x) => `${x.model}:${x.valid ? "ok" : "bad"}:${x.ms}ms`).join(" ")}\n`);
  }
}
console.log(JSON.stringify(runs));
