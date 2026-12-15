-- 202612151200_refresh_token_rotation 되돌리기. 색인과 세 칸을 지웁니다. 갱신 토큰 행은 지우지 않습니다.
-- 되돌린 뒤의 서버(교체 전 방식)는 교체로 생긴 행도 각자 쓸 수 있는 토큰으로 봅니다. 바뀐 행(rotated_at이 있던 행)을 막으려면
-- 되돌리기 전에 아래로 폐기합니다(운영 데이터 쓰기라 사람이 판단합니다).
--   UPDATE refresh_tokens SET revoked_at = now() WHERE rotated_at IS NOT NULL AND revoked_at IS NULL;
DROP INDEX refresh_tokens_session_id_idx;
DROP INDEX refresh_tokens_token_hash_idx;
ALTER TABLE refresh_tokens DROP COLUMN rotated_at;
ALTER TABLE refresh_tokens DROP COLUMN session_started_at;
ALTER TABLE refresh_tokens DROP COLUMN session_id;
