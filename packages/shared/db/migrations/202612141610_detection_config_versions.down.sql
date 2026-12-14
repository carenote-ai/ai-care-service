-- 202612141610_detection_config_versions 되돌리기. 보관한 설정 버전도 사라집니다. 다시 올린 뒤 API가 켜지면 지금 버전만 다시 들어가고,
-- 그 사이 직전 버전으로 계산한 낙상 이벤트는 보관에 없는 버전이 되어 점수 불일치(MISMATCH)로 표시됩니다.
DROP TABLE detection_config_versions;
