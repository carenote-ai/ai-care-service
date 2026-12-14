-- 202612141200_incidents_source_device_id: 사건 유일 색인을 기기 + 이벤트 번호로 (명세 07장 4-4 `incidents`·5 색인 표, 03 F-INC-01, 부록 B 321번, #561)
--
-- incidents.source_device_id: 사건을 만든 기기(devices.id). 사건을 만든 이벤트(incident_devices에서 event_id = source_event_id인 행)의 기기와 같습니다.
-- 도움 요청 사건(F-DET-05)은 대상자 폰이 만들어 devices.id가 없으므로 null입니다.
-- 이벤트 ID는 기기가 만든 무작위 UUID라 다른 기기와 같을 수 있어, 유일 색인을 source_event_id 하나에서 (source_device_id, source_event_id)로 바꿉니다.
-- PostgreSQL에서 null이 든 행끼리는 유일 검사에서 서로 겹치지 않습니다.
--
-- 기존 행: 사건을 만든 이벤트의 incident_devices 행에서 기기를 채웁니다. 같은 사건·같은 이벤트 ID의 행이 둘 이상이면
-- (다른 기기가 같은 이벤트 ID로 병합된 드문 경우) 가장 먼저 만든 행의 기기를 씁니다. 그런 행이 없는 사건은 null로 둡니다.
-- 채우는 동안 updated_at 트리거를 끕니다. 칸을 채우는 것은 사건이 바뀐 것이 아니라서 지난 사건의 수정 시각을 바꾸지 않습니다.
-- 되돌리기: 202612141200_incidents_source_device_id.down.sql

ALTER TABLE incidents ADD COLUMN source_device_id uuid;
ALTER TABLE incidents ADD CONSTRAINT incidents_source_device_id_devices_id_fk FOREIGN KEY (source_device_id) REFERENCES devices (id);

ALTER TABLE incidents DISABLE TRIGGER incidents_set_updated_at;
UPDATE incidents i
SET source_device_id = first_camera.device_id
FROM (
  SELECT DISTINCT ON (d.incident_id) d.incident_id, d.device_id
  FROM incident_devices d
  JOIN incidents s ON s.id = d.incident_id AND s.source_event_id = d.event_id
  ORDER BY d.incident_id, d.created_at, d.id
) first_camera
WHERE first_camera.incident_id = i.id;
ALTER TABLE incidents ENABLE TRIGGER incidents_set_updated_at;

DROP INDEX incidents_source_event_id_key;
CREATE UNIQUE INDEX incidents_source_device_id_source_event_id_key ON incidents (source_device_id, source_event_id);
