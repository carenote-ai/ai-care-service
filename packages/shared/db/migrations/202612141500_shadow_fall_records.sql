-- 202612141500_shadow_fall_records: 규칙이 놓친 낙상의 섀도 모델 기록 전용 메시지 (명세 07장 3·4-3 `shadow_fall_records`, 7장 6 보존, 03 F-DET-02, 06장 3-1, 부록 B 320번, #612)
--
-- 감지 앱이 규칙 낙상 후보 없이 보낸 `SHADOW_FALL_RECORD`를 한 건에 한 줄로 둡니다. 사건이 없는 기록이라 incident_devices.shadow_model과 따로 둡니다.
-- 칸은 07장 4-3 그대로입니다. 좌표·특징값·의심 점수 칸은 만들지 않습니다. 기록용이고 서버의 어떤 판정도 이 표를 읽지 않습니다.
-- event_id: 감지 앱이 만든 이벤트 ID. 07장 4-3이 유일로 정했고, 같은 이벤트를 다시 받으면 처음 응답을 그대로 줍니다(06장 3-1).
-- score: shadowModel.score 0~1 (numeric(4,3)). 범위는 06장 3-1의 형식 검사(400)와 같게 DB에서도 막습니다.
-- received_at은 서버(DB) 시각입니다. 보존 정리가 이 칸으로 shadow.record_keep_day일 지난 행을 지웁니다(7장 6, `[제안]` 보안 확인 전).
-- 색인: (device_id, received_at) (07장 4-3).
-- 새 표라 기존 행이 없습니다.
-- 되돌리기: 202612141500_shadow_fall_records.down.sql

CREATE TABLE shadow_fall_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  event_id uuid NOT NULL,
  device_id uuid NOT NULL,
  recipient_id uuid NOT NULL,
  exceeded_at timestamp with time zone NOT NULL,
  sent_at timestamp with time zone NOT NULL,
  received_at timestamp with time zone NOT NULL,
  model_version text NOT NULL,
  score numeric(4,3) NOT NULL,
  config_version text NOT NULL,
  CONSTRAINT shadow_fall_records_event_id_key UNIQUE (event_id),
  CONSTRAINT shadow_fall_records_score_range_check CHECK (score >= 0 AND score <= 1)
);
CREATE TRIGGER shadow_fall_records_set_updated_at BEFORE UPDATE ON shadow_fall_records FOR EACH ROW EXECUTE FUNCTION set_updated_at();
ALTER TABLE shadow_fall_records ADD CONSTRAINT shadow_fall_records_device_id_devices_id_fk FOREIGN KEY (device_id) REFERENCES devices (id);
ALTER TABLE shadow_fall_records ADD CONSTRAINT shadow_fall_records_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
CREATE INDEX shadow_fall_records_device_id_received_at_idx ON shadow_fall_records (device_id, received_at);
