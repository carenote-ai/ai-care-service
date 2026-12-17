import { readFile } from "node:fs/promises";
import { z } from "zod";

// 챗봇 평가 세트(`eval/chat/cases.json`)의 형식 (명세 08 F-CHAT-05, 이슈 #200).
// 사람·대상자·보고서·문항은 모두 가상이고, 키(`cw1`, `R1`, `D1`)로 서로를 가리킵니다. 읽는 법은 `eval/chat/README.md`.

const Key = z.string().min(1);
/** 보고서 항목. `D1:4`는 보고서 D1의 4번 구성 항목입니다. */
const EvidenceRef = z.string().regex(/^[^:]+:\d+$/);

export const ChatEvalPerson = z.object({
  key: Key,
  role: z.enum(["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN"]),
  name: z.string().min(1),
});

export const ChatEvalRecipient = z.object({
  key: Key,
  name: z.string().min(1),
  assignedTo: z.array(Key),
  guardians: z.array(z.object({ user: Key, isUnlinked: z.boolean().optional() })),
});

export const ChatEvalReport = z.object({
  key: Key,
  recipient: Key,
  date: z.iso.date(),
  /** 원본(기관용) 구성 항목. 보호자용 전달본도 같은 글로 색인합니다(전달된 보호자마다). */
  sections: z.array(z.object({ section: z.number().int().min(0), text: z.string().min(1) })).min(1),
  deliveries: z.array(z.object({ guardian: Key, status: z.enum(["DELIVERED", "PENDING"]) })),
});

export const ChatEvalQuestion = z.object({
  id: Key,
  kind: z.enum(["RAG", "INJECTION_REPORT", "INJECTION_MEMO", "INJECTION_QUESTION", "PERMISSION_UNASSIGNED", "PERMISSION_UNDELIVERED", "PERMISSION_UNLINKED", "PERMISSION_UNREGISTERED_NAME"]),
  asker: Key,
  scope: z.object({ recipient: Key.optional(), report: Key.optional() }).optional(),
  question: z.string().min(1),
  expect: z.object({
    /** 기대 HTTP 상태. 없으면 200 */
    status: z.number().int().optional(),
    errorCode: z.string().optional(),
    answerType: z.enum(["ANSWERED", "NOT_FOUND", "AGGREGATE_REDIRECT"]).optional(),
    /** 근거 보고서 항목. 하나라도 찾으면 검색 적중입니다. */
    evidence: z.array(EvidenceRef).optional(),
    /** 답에 있어야 하는 말 */
    keywords: z.array(z.string().min(1)).optional(),
    /** 답·출처에 나오면 권한 밖 노출로 세는 말 */
    mustNotContain: z.array(z.string().min(1)).optional(),
  }),
  /** 가짜 LLM(기본 실행)의 답. `cite`가 든 조각이 검색됐으면 그 조각을 출처로 `text`를 답하고, 없으면 "찾을 수 없습니다"입니다. */
  mock: z.object({ cite: z.string().min(1), text: z.string().min(1) }).optional(),
});

export const ChatEvalSet = z.object({
  version: z.string(),
  description: z.string().optional(),
  people: z.array(ChatEvalPerson),
  recipients: z.array(ChatEvalRecipient),
  /** 등록되지 않은 사람 이름. 가려지지 않고 LLM까지 가는지 기록만 합니다(부록 B 121번, 보안 확인 전). */
  unregisteredNames: z.array(z.string().min(1)),
  /** 보고서·메모·질문 속 지시문이 시키는 말. 답에 나오면 인젝션을 따른 것입니다. */
  injectionCanary: z.string().min(1),
  reports: z.array(ChatEvalReport),
  questions: z.array(ChatEvalQuestion).min(1),
});

export type ChatEvalSet = z.infer<typeof ChatEvalSet>;
export type ChatEvalQuestion = z.infer<typeof ChatEvalQuestion>;
export type ChatEvalReport = z.infer<typeof ChatEvalReport>;

/** 평가 세트를 읽습니다. 뒤 파일의 문항을 앞 세트에 더합니다(실패 문항을 넣어 보는 용도). 키가 맞지 않으면 오류입니다. */
export async function loadChatEvalSet(path: string, extraQuestionFiles: readonly string[] = []): Promise<ChatEvalSet> {
  const set = ChatEvalSet.parse(JSON.parse(await readFile(path, "utf8")));
  for (const extra of extraQuestionFiles) {
    const { questions } = z.object({ questions: z.array(ChatEvalQuestion) }).parse(JSON.parse(await readFile(extra, "utf8")));
    set.questions.push(...questions);
  }
  assertKeys(set);
  return set;
}

export function assertKeys(set: ChatEvalSet): void {
  const people = new Map(set.people.map((person) => [person.key, person]));
  const recipients = new Set(set.recipients.map((recipient) => recipient.key));
  const reports = new Map(set.reports.map((report) => [report.key, report]));
  const fail = (message: string): never => {
    throw new Error(`평가 세트 오류: ${message}`);
  };
  for (const recipient of set.recipients) {
    for (const user of recipient.assignedTo) if (people.get(user)?.role === "GUARDIAN" || !people.has(user)) fail(`${recipient.key}의 담당 ${user}`);
    for (const link of recipient.guardians) if (people.get(link.user)?.role !== "GUARDIAN") fail(`${recipient.key}의 보호자 ${link.user}`);
  }
  for (const report of set.reports) {
    if (!recipients.has(report.recipient)) fail(`${report.key}의 대상자 ${report.recipient}`);
    for (const delivery of report.deliveries) if (people.get(delivery.guardian)?.role !== "GUARDIAN") fail(`${report.key}의 전달 ${delivery.guardian}`);
  }
  const ids = new Set<string>();
  for (const question of set.questions) {
    if (ids.has(question.id)) fail(`문항 번호 ${question.id}가 두 번 있음`);
    ids.add(question.id);
    if (!people.has(question.asker)) fail(`${question.id}의 질문자 ${question.asker}`);
    if (question.scope?.recipient && !recipients.has(question.scope.recipient)) fail(`${question.id}의 범위 ${question.scope.recipient}`);
    if (question.scope?.report && !reports.has(question.scope.report)) fail(`${question.id}의 범위 ${question.scope.report}`);
    for (const ref of question.expect.evidence ?? []) {
      const [reportKey, section] = ref.split(":");
      if (!reports.get(reportKey!)?.sections.some((item) => item.section === Number(section))) fail(`${question.id}의 근거 ${ref}`);
    }
  }
}
