-- 202612131900_incident_devices_shadow_model: 감지 이벤트의 섀도 낙상 모델 결과 (명세 07장 4-4 `incident_devices`, 03 F-DET-02, 06장 3-1, 부록 B 319번, #604)
--
-- incident_devices.shadow_model: 그 감지 이벤트의 `shadowModel`({"version", "score"})을 그대로 둡니다.
-- 감지 이벤트마다 한 줄이라 병합된 카메라의 점수도 남습니다. 보내지 않은 이벤트, 형식이 어긋나 버린 값, 누움 이벤트는 null입니다.
-- 기록용입니다. 경보, 의심 점수, 119, 서버 재계산(SR-18)은 이 칸을 읽지 않습니다.
-- 기존 행은 모두 null입니다.
-- 되돌리기: 202612131900_incident_devices_shadow_model.down.sql

ALTER TABLE incident_devices ADD COLUMN shadow_model jsonb;
