-- 202612181700_llm_model_settings: 관리자가 작업별로 고른 LLM 모델 별칭 (명세 07장 4-8, 02 F-ADM-04, 부록 B 286·317번, 이슈 #417)
--
-- 작업(LlmTask: DOCUMENT_EXTRACT·DAILY_REPORT·CHAT)마다 한 줄입니다. 줄이 없으면 처음 값(환경변수 LLM_MODEL, 챗봇은 LLM_CHAT_MODEL)을 씁니다.
-- 그래서 처음 줄을 넣지 않습니다. 별칭만 두고 모델의 주소·키는 두지 않습니다.
-- 명세가 task를 기본 키로 정해 id 칸을 두지 않습니다(공통 규약 9 "기본 컬럼"과 다름, PR 본문).
-- 별칭의 글자는 영문·숫자·: _ . -, 47자까지입니다(부록 B 317번). 허용 목록(LLM_ALLOWED_MODELS)에 있는지는 API가 봅니다.
-- 표 이름과 칸은 명세 [제안]입니다. 바꾼 이력은 감사 로그 ADMIN_LLM_MODEL_CHANGED에 있습니다.
-- 되돌리기: 202612181700_llm_model_settings.down.sql

CREATE TABLE llm_model_settings (
  task text PRIMARY KEY,
  model_alias text NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT llm_model_settings_task_check CHECK (task IN ('DOCUMENT_EXTRACT', 'DAILY_REPORT', 'CHAT')),
  CONSTRAINT llm_model_settings_model_alias_check CHECK (model_alias ~ '^[A-Za-z0-9:_.-]{1,47}$')
);
ALTER TABLE llm_model_settings ADD CONSTRAINT llm_model_settings_updated_by_users_id_fk FOREIGN KEY (updated_by) REFERENCES users (id);
CREATE TRIGGER llm_model_settings_set_updated_at BEFORE UPDATE ON llm_model_settings FOR EACH ROW EXECUTE FUNCTION set_updated_at();
