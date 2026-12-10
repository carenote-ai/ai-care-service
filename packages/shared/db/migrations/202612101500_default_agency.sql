-- 202612101500_default_agency: 운영 기본 소속 기관 1건 (#173 전까지의 임시 데이터)
--
-- 운영 `agencies`가 비어 있어 가입 화면(#87, PR #475)에서 소속 기관을 고를 수 없고 가입 신청이 막힙니다.
-- 기관 등록 API(`POST /agencies`)와 관리 화면은 #173에서 만들 예정이라, 그 전까지 쓸 기본 기관 1건을 넣습니다.
-- 이름·주소·연락처는 #173 화면에서 고칩니다.
--
-- - ID와 값은 시드 기관(`backend/api/src/seed/ids.ts`의 `SEED_IDS.agency`, `seed.ts`의 `runSeed`)과 똑같습니다.
--   시드(`pnpm db:seed`, 운영 시연 시드 `seed-demo`, #411)는 이 행이 있으면 건너뛰므로(onConflictDoNothing)
--   어느 DB에서 어느 쪽이 먼저 돌아도 기관은 1건이고 값도 같으며, 시드 계정·대상자가 이 기관에 붙습니다.
--   시드의 기관 값을 바꾸면 이 파일은 고치지 않고(병합된 마이그레이션) 새 마이그레이션으로 맞춥니다.
-- - 여러 번 돌아도, 같은 ID의 행이 이미 있어도 바꾸지 않습니다(ON CONFLICT DO NOTHING). 다른 기관이 있어도 그대로 둡니다.
-- - 보고서 수신 주소는 예약 최상위 도메인(.test, RFC 2606)이라 실제로 메일이 가지 않습니다.
-- - 다른 표(감사 로그 포함)는 건드리지 않습니다.
-- 되돌리기: 202612101500_default_agency.down.sql

INSERT INTO agencies (id, sido, sigungu, name, report_email, phone)
VALUES ('20000000-0000-4000-8000-000000000001', '서울특별시', '○○구', '시범 기관', 'agency@example.test', '02-000-0000')
ON CONFLICT (id) DO NOTHING;
