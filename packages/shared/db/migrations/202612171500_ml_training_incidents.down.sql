-- 202612171500_ml_training_incidents 되돌리기. 뷰와 설정 한 줄 표만 지웁니다.
-- ml_private 스키마·키 표는 운영에서 인프라 db-init이 만든 것이라 지우지 않습니다(로컬 대역도 그대로 둡니다).
-- pgcrypto 확장도 다른 곳이 쓸 수 있어 그대로 둡니다.
DROP VIEW ml_training_incidents;
DROP TABLE ml_view_settings;
