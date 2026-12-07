// 모의 119 메시지 (명세 6장 8-7). Discord 119 신고 채널에 보내는 텍스트 메시지의 내용입니다.
// 이름, 주소, 나이·성별, 전화번호는 넣지 않습니다. 신고 내용은 `emergency_calls.payload_enc`에만 둡니다.
// 메시지에 넣는 정보의 범위와 웹훅 주소 관리는 보안 확인 전입니다(SQS 검토 10번).
import { z } from "zod";
import { EmergencyCallTrigger } from "../enums/index.js";
import { DateTime } from "../common.js";

export const Mock119MessageKind = z.enum(["ACCEPT", "RECOVERED"]);
export type Mock119MessageKind = z.infer<typeof Mock119MessageKind>;

/** 접수: 모의 119 신고, 사건 번호, 접수 사유, 감지 시각, 재전송 횟수, `AD-061` 링크. */
export const Mock119AcceptMessage = z.strictObject({
  kind: z.literal("ACCEPT"),
  displayNo: z.string(),
  trigger: EmergencyCallTrigger,
  detectedAt: DateTime,
  retryCount: z.number().int().nonnegative(),
  adminLink: z.string(),
});
export type Mock119AcceptMessage = z.infer<typeof Mock119AcceptMessage>;

/** 정상 회복: 정상 회복, 사건 번호, 회복 판정 시각, `AD-061` 링크 (F-ESC-07 6번). */
export const Mock119RecoveredMessage = z.strictObject({
  kind: z.literal("RECOVERED"),
  displayNo: z.string(),
  recoveredAt: DateTime,
  adminLink: z.string(),
});
export type Mock119RecoveredMessage = z.infer<typeof Mock119RecoveredMessage>;

/**
 * 허용 목록 방식: 위 필드만 메시지 문장으로 만듭니다. 객체에 다른 키가 있으면 거부합니다(`strictObject`).
 */
export const Mock119Message = z.discriminatedUnion("kind", [Mock119AcceptMessage, Mock119RecoveredMessage]);
export type Mock119Message = z.infer<typeof Mock119Message>;
