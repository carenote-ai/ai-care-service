-- 202612151700_refresh_token_rotation: 갱신 토큰 교체·재사용 폐기·최장 세션 (명세 07장 4-1 `refresh_tokens`, 02 F-AUTH-04 3번, 부록 B 335번, #640)
--
-- session_id: 로그인 한 번에서 이어진 갱신 토큰들(세션 묶음)이 같이 쓰는 값. 재사용이 감지되거나 로그아웃하면 같은 값의 행을 모두 폐기합니다.
-- session_started_at: 그 로그인 시각. 여기서 auth.session_max_day(30일)가 지나면 갱신해도 401입니다.
-- rotated_at: 이 행이 새 행으로 바뀐 시각. 바뀐 행이 auth.refresh_reuse_grace_sec(30초) 뒤에 다시 오면 재사용으로 봅니다.
--
-- 기존 행: 행마다 새 묶음(gen_random_uuid())이고, 로그인 시각은 만든 시각(created_at)입니다. 교체 전 방식이라 행 하나가 로그인 한 번입니다.
-- 채우는 동안 updated_at 트리거를 끕니다. 칸을 채우는 것은 토큰이 바뀐 것이 아니기 때문입니다.
-- 새 행의 기본값(묶음 새로, 로그인 시각 지금)은 로그인이 쓰고, 갱신은 직전 행의 두 값을 이어받아 넣습니다.
-- 되돌리기: 202612151700_refresh_token_rotation.down.sql

ALTER TABLE refresh_tokens DISABLE TRIGGER refresh_tokens_set_updated_at;
ALTER TABLE refresh_tokens ADD COLUMN session_id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE refresh_tokens ADD COLUMN session_started_at timestamp with time zone;
UPDATE refresh_tokens SET session_started_at = created_at;
ALTER TABLE refresh_tokens ENABLE TRIGGER refresh_tokens_set_updated_at;
ALTER TABLE refresh_tokens ALTER COLUMN session_started_at SET DEFAULT now();
ALTER TABLE refresh_tokens ALTER COLUMN session_started_at SET NOT NULL;
ALTER TABLE refresh_tokens ADD COLUMN rotated_at timestamp with time zone;

CREATE INDEX refresh_tokens_token_hash_idx ON refresh_tokens (token_hash);
CREATE INDEX refresh_tokens_session_id_idx ON refresh_tokens (session_id);
