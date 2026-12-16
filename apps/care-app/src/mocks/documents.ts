// 문서 API mock(#157, 이슈 #152 중간발표 범위). 응답 형식은 `packages/contracts`의 문서 응답 그대로입니다.
// 올린 파일 이름으로 장면을 고릅니다: `scan`=글자 없음(400), `fail`=추출 실패, `slow`=첫 확인은 아직 읽는 중,
// `partial`=누락·확인 필요 항목이 있고 필수 항목이 비어 있음, `missed`=전화 미수신(건강 등이 원문에 없지만 필수 아님), `mismatch`=문서 속 대상자 번호가 다름. 그 밖에는 정상 기록(`eval/source/N01.txt` 모양).
import type { DocumentDetailResponse, DuplicateResolution, ErrorCode, ExtractedVisitLogFields } from "@ai-care/contracts";
import { requiredMissing } from "../features/documents/view.js";
import type { MockVisitLog, MockVisitLogs } from "./visitLogs.js";

export interface MockDocumentDeps {
  ok(data: unknown, status?: number): Response;
  fail(code: ErrorCode, details?: unknown): Response;
  now(): Date;
  /** 지금 로그인한 사람이 생활지원사인지 확인하고, 아니면 돌려줄 응답 */
  requireCareWorker(req: Request): Response | { viewerId: string };
  /** 배정된 대상자 ID들 */
  assignedRecipientIds(): string[];
  /** 추출이 끝나면 확인 전 기록을 안부확인 mock에 만듭니다(서버처럼 `GET`·`PATCH /visit-logs/{id}`가 됨). */
  visitLogs(): MockVisitLogs;
}

interface MockDocument {
  id: string;
  /** 추출이 끝나기 전에는 `null` */
  visitLogId: string | null;
  uploaderId: string;
  scenario: "normal" | "fail" | "slow" | "partial" | "missed" | "mismatch";
  status: DocumentDetailResponse["status"];
  recipientId: string;
}

export interface MockDocuments {
  /** 서버가 받은 올리기(받은 파일 이름과 대상자) */
  uploads: Array<{ recipientId: string; fileName: string }>;
  /** 확인 완료가 처리된 기록 ID들 */
  confirmed: string[];
  /** "추출 결과 버리기"로 취소된 확인 전 기록 ID들(이슈 655, `[제안]`) */
  discarded: string[];
}

const SOURCE_TEXT = [
  "대상자 번호: TEST-S01",
  "방문일: 2026-12-09 10:05~10:40 (방문)",
  "건강: 양호 / 식사: 확인(2끼) / 복약: 복용 / 정서: 안정 / 특이사항: 없음",
  "메모: 아침과 점심을 드셨고 약도 드신 것을 약통으로 확인함.",
].join("\n");

function fieldsFor(scenario: MockDocument["scenario"]): ExtractedVisitLogFields {
  const normal: ExtractedVisitLogFields = {
    recipientCode: "TEST-S01",
    recipientName: "홍○○",
    careWorkerName: "김○○",
    visitDate: "2026-12-09",
    startTime: "10:05",
    endTime: "10:40",
    serviceType: "VISIT",
    health: "GOOD",
    mealStatus: "CONFIRMED",
    mealCount: 2,
    medication: "TAKEN",
    emotion: "STABLE",
    specialNote: "NONE",
    memo: "아침과 점심을 드셨고 약도 드신 것을 약통으로 확인함.",
    temperatureC: 36.4,
    systolicBp: 124,
    diastolicBp: 78,
    fallRiskEnv: "OK",
    fireHeating: "OK",
    cameraStatus: "OK",
    callResult: null,
    missedCallCount: null,
    voiceAbnormality: null,
  };
  if (scenario === "partial") return { ...normal, endTime: null, health: null };
  if (scenario === "missed") {
    return {
      ...normal,
      serviceType: "PHONE",
      health: null,
      mealStatus: null,
      mealCount: null,
      medication: null,
      emotion: null,
      temperatureC: null,
      systolicBp: null,
      diastolicBp: null,
      fallRiskEnv: null,
      fireHeating: null,
      cameraStatus: null,
      callResult: "MISSED",
      missedCallCount: 2,
    };
  }
  return normal;
}

/** 파일 이름·대상자로 만든 문서 하나를 다루는 mock. `createMockServer`가 `/documents`·`/visit-logs/{id}/confirmation`을 이쪽으로 넘깁니다. */
export function createMockDocuments(deps: MockDocumentDeps) {
  const documents = new Map<string, MockDocument>();
  const state: MockDocuments = { uploads: [], confirmed: [], discarded: [] };
  let seq = 0;
  const uuid = (kind: number) => `${kind}0000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

  function detail(doc: MockDocument): DocumentDetailResponse {
    if (doc.status === "FAILED") {
      return {
        documentId: doc.id,
        status: "FAILED",
        visitLogId: null,
        fields: null,
        review: null,
        extractedText: SOURCE_TEXT,
        failReason: "내용을 정리하지 못했습니다.",
      };
    }
    if (doc.status !== "EXTRACTED") {
      return { documentId: doc.id, status: doc.status, visitLogId: null, fields: null, review: null, extractedText: null, failReason: null };
    }
    const fields = fieldsFor(doc.scenario);
    const partial = doc.scenario === "partial";
    return {
      documentId: doc.id,
      status: "EXTRACTED",
      visitLogId: doc.visitLogId,
      fields,
      review: {
        missing: partial ? ["endTime", "health"] : doc.scenario === "missed" ? ["health", "mealStatus", "medication", "emotion"] : [],
        ambiguous: partial ? [{ field: "mealStatus", evidence: "대충 드신 듯 / 언제 드셨는지는 알 수 없음" }] : [],
        isRecipientCodeMismatch: doc.scenario === "mismatch",
      },
      extractedText: SOURCE_TEXT,
      failReason: null,
    };
  }

  async function upload(req: Request, form: FormData | null): Promise<Response> {
    const auth = deps.requireCareWorker(req);
    if (auth instanceof Response) return auth;
    const recipientId = form?.get("recipientId");
    const file = form?.get("file");
    if (typeof recipientId !== "string" || !(file instanceof File)) {
      return deps.fail("VALIDATION_FAILED", {
        fields: [
          ...(typeof recipientId === "string" ? [] : [{ field: "recipientId", reason: "REQUIRED" }]),
          ...(file instanceof File ? [] : [{ field: "file", reason: "REQUIRED" }]),
        ],
      });
    }
    if (!deps.assignedRecipientIds().includes(recipientId)) return deps.fail("AUTH_ROLE_FORBIDDEN");
    const lower = file.name.toLowerCase();
    if (!lower.endsWith(".pdf") || (file.type !== "" && file.type !== "application/pdf")) {
      return deps.fail("DOCUMENT_TYPE_NOT_ALLOWED", { reason: "NOT_PDF" });
    }
    if (lower.includes("scan")) return deps.fail("DOCUMENT_NO_TEXT");
    state.uploads.push({ recipientId, fileName: file.name });
    const scenario = lower.includes("fail")
      ? "fail"
      : lower.includes("slow")
        ? "slow"
        : lower.includes("partial")
          ? "partial"
          : lower.includes("missed")
            ? "missed"
            : lower.includes("mismatch")
            ? "mismatch"
            : "normal";
    const doc: MockDocument = {
      id: uuid(2),
      visitLogId: null,
      uploaderId: auth.viewerId,
      scenario,
      status: "EXTRACTING",
      recipientId,
    };
    documents.set(doc.id, doc);
    return deps.ok({ documentId: doc.id, status: doc.status }, 202);
  }

  function get(req: Request, documentId: string): Response {
    const auth = deps.requireCareWorker(req);
    if (auth instanceof Response) return auth;
    const doc = documents.get(documentId);
    if (!doc || doc.uploaderId !== auth.viewerId) return deps.fail("RESOURCE_NOT_FOUND");
    // 확인하면 읽기가 끝납니다(`slow`는 한 번 더 기다림).
    if (doc.status === "EXTRACTING") {
      if (doc.scenario === "slow") {
        doc.scenario = "normal";
        return deps.ok(detail(doc));
      }
      doc.status = doc.scenario === "fail" ? "FAILED" : "EXTRACTED";
    }
    if (doc.status === "EXTRACTED" && doc.visitLogId === null) {
      // 서버가 채운 이름 칸은 기록의 입력 항목이 아닙니다.
      const values = Object.fromEntries(Object.entries(fieldsFor(doc.scenario)).filter(([name]) => !["recipientCode", "recipientName", "careWorkerName"].includes(name)));
      doc.visitLogId = deps.visitLogs().add({ recipientId: doc.recipientId, careWorkerId: doc.uploaderId, status: "DRAFT", source: "PDF", documentId: doc.id, fields: values });
    }
    return deps.ok(detail(doc));
  }

  const draftOf = (visitLogId: string): { doc: MockDocument; log: MockVisitLog } | null => {
    const doc = [...documents.values()].find((d) => d.visitLogId === visitLogId);
    const log = deps.visitLogs().records.find((r) => r.id === visitLogId);
    return doc && log ? { doc, log } : null;
  };

  async function confirm(req: Request, visitLogId: string): Promise<Response> {
    const auth = deps.requireCareWorker(req);
    if (auth instanceof Response) return auth;
    const found = draftOf(visitLogId);
    if (!found || found.doc.uploaderId !== auth.viewerId) return deps.fail("RESOURCE_NOT_FOUND");
    const { log } = found;
    if (log.status !== "DRAFT") return deps.fail("REPORT_STATUS_CONFLICT", { status: log.status });
    const body = (await req.json().catch(() => null)) as { duplicateResolution?: DuplicateResolution | null } | null;
    const missing = requiredMissing(log.fields as ExtractedVisitLogFields);
    if (missing.length > 0) return deps.fail("VALIDATION_FAILED", { fields: missing.map((field) => ({ field, reason: "REQUIRED" })) });
    const existing = deps.visitLogs().records.find((r) => r.status === "CONFIRMED" && r.recipientId === log.recipientId && r.fields.visitDate === log.fields.visitDate);
    const resolution = body?.duplicateResolution ?? null;
    if (existing && resolution === null) return deps.fail("VISIT_LOG_DUPLICATE", { existingVisitLogId: existing.id });
    const applied = existing ? resolution : null;
    const result = { status: "CONFIRMED", duplicateResolution: applied, supersededVisitLogId: null as string | null, discardedVisitLogId: null as string | null };
    if (existing && applied === "KEEP_EXISTING") {
      log.status = "CANCELLED";
      return deps.ok({ ...result, visitLogId: existing.id, confirmedAt: existing.confirmedAt, discardedVisitLogId: visitLogId });
    }
    log.status = "CONFIRMED";
    log.confirmedAt = deps.now().toISOString();
    state.confirmed.push(visitLogId);
    if (existing && applied === "REPLACE") {
      existing.status = "SUPERSEDED";
      existing.supersededById = log.id;
      result.supersededVisitLogId = existing.id;
    }
    return deps.ok({ ...result, visitLogId, confirmedAt: log.confirmedAt });
  }

  /** 확인 전 추출 초안의 취소(`POST /visit-logs/{visitLogId}/cancellation`). 서버처럼 지우지 않고 `CANCELLED`로 남깁니다. */
  function discard(req: Request, visitLogId: string): Response {
    const auth = deps.requireCareWorker(req);
    if (auth instanceof Response) return auth;
    const found = draftOf(visitLogId);
    if (!found || found.doc.uploaderId !== auth.viewerId) return deps.fail("RESOURCE_NOT_FOUND");
    found.log.status = "CANCELLED";
    if (!state.discarded.includes(visitLogId)) state.discarded.push(visitLogId);
    return deps.ok({ visitLogId, status: "CANCELLED" });
  }

  /** `/api/v1` 뒤 경로를 받아 문서 API면 응답을, 아니면 `null`을 돌려줍니다. */
  function handle(req: Request, path: string, form: FormData | null): Response | Promise<Response> | null {
    if (req.method === "POST" && path === "/documents") return upload(req, form);
    const doc = /^\/documents\/([^/]+)$/.exec(path);
    if (req.method === "GET" && doc) return get(req, decodeURIComponent(doc[1]!));
    const confirmation = /^\/visit-logs\/([^/]+)\/confirmation$/.exec(path);
    if (req.method === "POST" && confirmation) return confirm(req, decodeURIComponent(confirmation[1]!));
    // 추출 초안의 기록 ID일 때만 여기서 받고, 그 밖의 기록 취소는 안부확인 mock이 받습니다.
    const cancellation = /^\/visit-logs\/([^/]+)\/cancellation$/.exec(path);
    if (req.method === "POST" && cancellation) {
      const id = decodeURIComponent(cancellation[1]!);
      if ([...documents.values()].some((d) => d.visitLogId === id)) return discard(req, id);
    }
    return null;
  }

  return { handle, state };
}
