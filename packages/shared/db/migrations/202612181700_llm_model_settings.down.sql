-- 202612181700_llm_model_settings 되돌리기. 고른 별칭이 사라져 모든 작업이 처음 값(LLM_MODEL, 챗봇은 LLM_CHAT_MODEL)으로 돌아갑니다.
-- 바꾼 이력은 감사 로그(ADMIN_LLM_MODEL_CHANGED)에 남습니다.
DROP TABLE llm_model_settings;
