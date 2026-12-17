-- 202612141200_incidents_source_device_id 되돌리기. 유일 색인을 source_event_id 하나로 되돌리고 source_device_id 칸을 지웁니다.
-- 사건 행은 지우지 않습니다(명세 7장 1).
-- 올린 뒤에 다른 기기가 같은 이벤트 ID로 만든 사건이 둘 이상 생겼으면 source_event_id 하나로는 유일하지 않아 색인을 만들다 실패하고,
-- 이 파일 전체가 적용되지 않습니다(한 트랜잭션). 그때는 그 행들을 사람이 확인한 뒤 되돌립니다. 아래로 찾습니다.
--   SELECT source_event_id, count(*) FROM incidents GROUP BY source_event_id HAVING count(*) > 1;
DROP INDEX incidents_source_device_id_source_event_id_key;
CREATE UNIQUE INDEX incidents_source_event_id_key ON incidents (source_event_id);
ALTER TABLE incidents DROP COLUMN source_device_id;
