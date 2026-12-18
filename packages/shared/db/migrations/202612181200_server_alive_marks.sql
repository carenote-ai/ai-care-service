-- 202612181200_server_alive_marks: 서버 생존 신호 (명세 02 F-DEV-04 "개발 환경에서 서버가 꺼져 있던 시간은 가동률 계산에서 뺍니다", #766)
--
-- server_alive_marks: 서버 프로세스가 `report.server_alive_interval_sec`마다 남기는 "살아 있음" 시각.
--   alive_at: DB 시각(공통 규약 5-4). 신호 사이가 `report.server_down_gap_sec`보다 길면 그 사이를 서버가 꺼져 있던 시간으로 봅니다.
--   process_id: 신호를 남긴 프로세스(API·워커 구분). 어느 프로세스든 신호가 있으면 서버가 살아 있던 것으로 봅니다.
-- 되돌리기: 202612181200_server_alive_marks.down.sql

CREATE TABLE server_alive_marks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  process_id text NOT NULL,
  alive_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE TRIGGER server_alive_marks_set_updated_at BEFORE UPDATE ON server_alive_marks FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE INDEX server_alive_marks_alive_at_idx ON server_alive_marks (alive_at);
