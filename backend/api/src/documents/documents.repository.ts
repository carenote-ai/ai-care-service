import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, desc, eq } from "drizzle-orm";

const { documents, recipients, users, visitLogs } = schema;

export async function insertDocument(
  tx: DbExecutor,
  row: { id: string; recipientId: string; uploadedBy: string; storageKey: string; fileSize: number; pageCount: number },
): Promise<void> {
  await tx.insert(documents).values({ ...row, status: "UPLOADED" });
}

/** 문서와 대상자 번호·이름, 올린 사람 이름. 이름은 응답의 `fields`를 서버가 채우는 데 씁니다. */
export async function findDocument(db: DbExecutor, documentId: string) {
  const [row] = await db
    .select({
      id: documents.id,
      recipientId: documents.recipientId,
      uploadedBy: documents.uploadedBy,
      status: documents.status,
      failReason: documents.failReason,
      textStorageKey: documents.textStorageKey,
      recipientCode: recipients.recipientCode,
      recipientName: recipients.name,
      careWorkerName: users.name,
    })
    .from(documents)
    .innerJoin(recipients, eq(recipients.id, documents.recipientId))
    .innerJoin(users, eq(users.id, documents.uploadedBy))
    .where(eq(documents.id, documentId))
    .limit(1);
  return row;
}

/** 문서에서 만든 가장 최근 기록(취소된 것 제외). */
export async function findVisitLogOfDocument(db: DbExecutor, documentId: string) {
  const [row] = await db
    .select({ id: visitLogs.id, extractedValues: visitLogs.extractedValues, review: visitLogs.review })
    .from(visitLogs)
    .where(and(eq(visitLogs.documentId, documentId)))
    .orderBy(desc(visitLogs.createdAt))
    .limit(1);
  return row;
}
