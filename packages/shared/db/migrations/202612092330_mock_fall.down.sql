-- 202612092330_mock_fall 되돌리기. 칸을 지우면 그 칸의 제약과 외래 키도 함께 지워집니다.
-- 모의 사건 행은 지우지 않습니다(사건은 지우지 않음, 명세 7장 1). 되돌린 뒤에는 모의 표시만 사라져 보통의 테스트 사건으로 남습니다.
ALTER TABLE incidents DROP COLUMN mock_fall_requested_by;
ALTER TABLE incidents DROP COLUMN mock_fall_scenario;
ALTER TABLE devices DROP COLUMN is_simulator;
