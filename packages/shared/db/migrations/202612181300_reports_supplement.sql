-- 202612181300_reports_supplement: 사건 보고서 보완의 담당자 입력 칸을 저장할 곳 (명세 04 F-RPT-06 끝, 부록 B 226번, 이슈 #178)
--
-- 반려된 사건 보고서를 조치한 담당자가 "보완 완료"할 때 `POST /reports/{reportId}/regeneration` 본문의
-- `supplement: { cause, hospital, guardianContactResult, plan }`(모두 선택)를 받습니다. 큐 메시지에는 ID만 싣기 때문에(규약 6-1)
-- 생성 처리기가 이 값을 DB에서 읽어 새 판의 `content.accident`에 넣습니다. 명세 07장에 없는 칸이라 `[제안]`입니다.
--   supplement: NULL이면 입력 없음(일일 리포트와 보완 전 사건 보고서). 값은 사람이 쓴 글이라 로그에 넣지 않습니다.
--   기존 행은 NULL이라 데이터 변환이 없습니다.
-- 되돌리기: 202612181300_reports_supplement.down.sql

ALTER TABLE reports ADD COLUMN supplement jsonb;
