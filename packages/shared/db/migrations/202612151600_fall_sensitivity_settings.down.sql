-- 202612151600_fall_sensitivity_settings 되돌리기. 고른 묶음이 사라져 감지 설정은 처음 값(fall_sensitivity.default_preset)으로 돌아갑니다.
-- 감지 값이 바뀌면 설정 버전도 바뀌지만, 이미 보관한 버전(detection_config_versions)은 남으므로 바꾸기 전 버전의 낙상 이벤트도 그 값으로 재계산합니다.
DROP TABLE fall_sensitivity_settings;
