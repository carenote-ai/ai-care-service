import { Uuid } from "@ai-care/contracts";
import { appErrorOf, ok, validationFailed } from "@ai-care/shared";
import fastifyMultipart from "@fastify/multipart";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser } from "../auth/access.js";
import { createDocumentsService, type DocumentsDeps } from "./documents.service.js";

// 문서 API (명세 04 F-VLOG-03, 06장 3-7, 이슈 #152). 올리기는 생활지원사만, 조회는 올린 생활지원사 본인과 배정된 사회복지사만입니다.

export type DocumentRoutesDeps = DocumentsDeps & { jwtSecret: string };

const params = z.object({ documentId: Uuid });

export function documentRoutes(deps: DocumentRoutesDeps) {
  const service = createDocumentsService(deps);
  const guard = createAccessGuard(deps);
  const maxBytes = deps.config.upload.pdf_max_mb * 1024 * 1024;

  return async function register(instance: FastifyInstance): Promise<void> {
    // 한도보다 1바이트 더 읽어 한도를 넘었는지 알아냅니다. 파일은 1개, 다른 칸은 `recipientId` 하나만 받습니다.
    await instance.register(fastifyMultipart, { limits: { fileSize: maxBytes + 1, files: 1, fields: 4, parts: 6 }, throwFileSizeLimit: false });
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.post(
      "/documents",
      {
        schema: {
          tags: ["documents"],
          summary:
            "PDF 업로드(생활지원사, 배정된 대상자). multipart `recipientId`(먼저)와 `file`. 저장 전 검사(형식·크기·쪽수·암호·텍스트)를 통과하면 S3에 저장하고 추출 작업을 큐에 넣어 202. 걸리면 400 `DOCUMENT_TYPE_NOT_ALLOWED`·`DOCUMENT_NO_TEXT`",
          consumes: ["multipart/form-data"],
        },
        preHandler: guard({ roles: ["CARE_WORKER"] }),
      },
      async (request, reply) => {
        if (!request.isMultipart()) {
          throw validationFailed([{ field: "file", reason: "multipart_required" }]);
        }
        let recipientId: string | undefined;
        let file: { filename: string; bytes: Buffer; truncated: boolean } | undefined;
        for await (const part of request.parts()) {
          if (part.type === "file") {
            if (part.fieldname === "file" && !file) {
              const bytes = await part.toBuffer();
              file = { filename: part.filename, bytes, truncated: part.file.truncated };
            } else {
              part.file.resume();
            }
          } else if (part.fieldname === "recipientId" && typeof part.value === "string") {
            recipientId = part.value;
          }
        }
        const id = Uuid.safeParse(recipientId);
        if (!id.success || !file) {
          throw validationFailed([
            ...(!id.success ? [{ field: "recipientId", reason: "invalid_uuid" }] : []),
            ...(!file ? [{ field: "file", reason: "required" }] : []),
          ]);
        }
        if (file.truncated) {
          throw appErrorOf("DOCUMENT_TYPE_NOT_ALLOWED", { reason: "TOO_LARGE" });
        }
        const created = await service.upload(requireAuthUser(request), { recipientId: id.data, filename: file.filename, bytes: file.bytes }, request.traceId);
        reply.header("cache-control", "no-store");
        return reply.status(202).send(ok(request.traceId, created));
      },
    );

    app.get(
      "/documents/:documentId",
      {
        schema: { tags: ["documents"], summary: "문서 추출 진행·결과 조회(올린 생활지원사 본인, 배정된 사회복지사). 응답에 대상자 이름이 있어 캐시하지 않음", params },
        preHandler: guard({ roles: ["CARE_WORKER", "SOCIAL_WORKER"] }),
      },
      async (request, reply) => {
        const detail = await service.get(requireAuthUser(request), request.params.documentId, request.traceId);
        reply.header("cache-control", "no-store");
        return ok(request.traceId, detail);
      },
    );
  };
}
