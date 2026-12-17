// 서버 없이 본 기록 올리기의 요청·응답 형식 (명세 02 F-OPS-05·07, 06장 `POST /offline-view-logs`, 부록 B 87번, 이슈 #123).
// 담당자 폰이 서버에 닿지 않을 때 앱 안의 연결 실패 화면(`CM-090`)에서 이름과 전화 걸기를 본 기록을 폰에 남겼다가, 연결되면 올립니다.
//
// 명세 06장은 경로와 "`eventId`로 중복을 막고 늦게 기록됨으로 남김"만 정했습니다. 본문 모양은 이 파일에서 정한 것입니다(명세 반영 PR 전까지 `[제안]`):
// - 한 요청에 기록 하나. 폰이 만든 `eventId`(UUID)가 감사 로그의 `event_id`가 되어 같은 기록을 두 번 보내도 한 줄입니다.
// - `incidentId`는 긴급 푸시가 가진 사건 ID입니다. 감사 로그는 전화번호를 본 동작 `INCIDENT_PHONE_VIEWED`로 남기고 대상은 이 사건입니다.
// - `viewedAt`은 폰이 본 시각이고 감사 로그의 본 시각(`occurred_at`)이 됩니다. 서버가 받은 시각은 `detail.lateRecordedAt`에 남습니다(07장 4-8).
// 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
import { z } from "zod";
import { DateTime, Uuid } from "../common.js";

export const OfflineViewLogRequest = z.strictObject({
  eventId: Uuid,
  incidentId: Uuid,
  recipientId: Uuid,
  viewedAt: DateTime,
});
export type OfflineViewLogRequest = z.infer<typeof OfflineViewLogRequest>;

/** `isDuplicate`가 참이면 같은 `eventId`가 이미 있어 저장하지 않았다는 뜻입니다(그래도 앱은 성공으로 보고 폰의 기록을 지웁니다). */
export const OfflineViewLogResponse = z.strictObject({
  eventId: Uuid,
  isDuplicate: z.boolean(),
});
export type OfflineViewLogResponse = z.infer<typeof OfflineViewLogResponse>;
