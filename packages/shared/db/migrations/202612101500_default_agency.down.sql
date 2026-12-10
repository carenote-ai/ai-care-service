-- 202612101500_default_agency 되돌리기. 이 고정 ID의 기관 행만, 그 기관을 가리키는 행이 하나도 없을 때만 지웁니다.
-- 가입한 사용자·대상자·보고서 발송 기록이 이 기관을 가리키면 지우지 않고 남깁니다(외래 키 오류로 되돌리기가 멈추지 않게).
-- 시드가 넣은 같은 ID의 기관도 같은 조건으로만 지워집니다.
DELETE FROM agencies a
WHERE a.id = '20000000-0000-4000-8000-000000000001'
  AND NOT EXISTS (SELECT 1 FROM users u WHERE u.agency_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM recipients r WHERE r.agency_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM report_deliveries d WHERE d.agency_id = a.id);
