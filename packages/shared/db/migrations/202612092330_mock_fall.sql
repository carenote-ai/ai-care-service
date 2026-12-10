-- 202612092330_mock_fall: 관리자 모의 낙상의 칸 (명세 02 F-ADM-05, 7장 4-3·4-4, 부록 B 294·296번, #415)
--
-- devices.is_simulator: 이벤트 시뮬레이터 전용 기기. 모의 낙상이 고를 수 있는 기기를 가립니다. 바꾸는 API는 없습니다.
-- incidents.mock_fall_scenario·mock_fall_requested_by: 모의 낙상 사건의 각본(MockFallScenario)과 누른 관리자. 둘 다 있거나 둘 다 없습니다.
--
-- 시드 고정 ID 기기(SEED_IDS.devices.simulator)가 이미 있으면 참으로 바꿉니다. 운영에는 PR #411의 시드로 이 행이 이미 있고,
-- 시드의 기기 넣기는 이미 있는 행을 건드리지 않아(onConflictDoNothing) 시드를 다시 돌려도 칸이 켜지지 않기 때문입니다.
-- 새 DB는 시드가 참으로 넣습니다.
--
-- 판단 보조 뷰(ml_training_incidents·ml_shadow_incidents)는 아직 마이그레이션에 없어(#201·#203) 이 파일은 뷰와 GRANT를 건드리지 않습니다.
-- 그 뷰를 만드는 이슈가 mock_fall_scenario IS NULL 조건을 넣습니다(명세 7장 4-9, 8장 F-AI-01 4번).
-- 되돌리기: 202612092330_mock_fall.down.sql

ALTER TABLE devices ADD COLUMN is_simulator boolean NOT NULL DEFAULT false;
UPDATE devices SET is_simulator = true WHERE id = '50000000-0000-4000-8000-000000000003';

ALTER TABLE incidents ADD COLUMN mock_fall_scenario text;
ALTER TABLE incidents ADD COLUMN mock_fall_requested_by uuid;
ALTER TABLE incidents ADD CONSTRAINT incidents_mock_fall_scenario_check CHECK (mock_fall_scenario IN ('LYING', 'RECOVER'));
ALTER TABLE incidents ADD CONSTRAINT incidents_mock_fall_pair_check CHECK ((mock_fall_scenario IS NULL) = (mock_fall_requested_by IS NULL));
ALTER TABLE incidents ADD CONSTRAINT incidents_mock_fall_requested_by_users_id_fk FOREIGN KEY (mock_fall_requested_by) REFERENCES users (id);
