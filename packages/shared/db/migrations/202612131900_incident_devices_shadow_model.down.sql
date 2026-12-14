-- 202612131900_incident_devices_shadow_model 되돌리기. 저장한 섀도 모델 점수도 함께 사라집니다(기록용이라 판정에는 영향 없음).
ALTER TABLE incident_devices DROP COLUMN shadow_model;
