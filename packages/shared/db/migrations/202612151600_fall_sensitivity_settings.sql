-- 202612151600_fall_sensitivity_settings: 관리자가 고른 낙상 감지 민감도 묶음 (명세 07장 4-8, 02 F-ADM-04, 부록 B 327번, 이슈 #673)
--
-- 관리자가 AD-080에서 고른 묶음 이름(sit·high·normal·low) 한 줄만 둡니다. 묶음의 값은 config/detection.yaml의 fall_sensitivity.presets에 있습니다.
-- 한 줄로 막는 방법: singleton 칸이 늘 참(CHECK)이고 유일(UNIQUE)해서 두 번째 줄은 넣을 수 없습니다. 저장은 singleton으로 upsert합니다.
-- 줄이 없으면 처음 값(fall_sensitivity.default_preset, normal)을 씁니다. 그래서 처음 줄을 넣지 않습니다('높음'으로 넣지 않음, #673 배경).
-- 표 이름과 칸은 명세 [제안]입니다. 바꾼 이력은 감사 로그 ADMIN_FALL_SENSITIVITY_CHANGED에 있습니다.
-- 되돌리기: 202612151600_fall_sensitivity_settings.down.sql

CREATE TABLE fall_sensitivity_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  singleton boolean NOT NULL DEFAULT true,
  preset text NOT NULL,
  updated_by uuid NOT NULL,
  CONSTRAINT fall_sensitivity_settings_singleton_key UNIQUE (singleton),
  CONSTRAINT fall_sensitivity_settings_singleton_check CHECK (singleton),
  CONSTRAINT fall_sensitivity_settings_preset_check CHECK (preset IN ('sit', 'high', 'normal', 'low'))
);
ALTER TABLE fall_sensitivity_settings ADD CONSTRAINT fall_sensitivity_settings_updated_by_users_id_fk FOREIGN KEY (updated_by) REFERENCES users (id);
CREATE TRIGGER fall_sensitivity_settings_set_updated_at BEFORE UPDATE ON fall_sensitivity_settings FOR EACH ROW EXECUTE FUNCTION set_updated_at();
