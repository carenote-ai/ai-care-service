-- 202612181730_user_absences: 담당자 부재 기간 (명세 07장 4-1 `user_absences`, 02 F-RCP-06, v0.12 `[제안]`, 부록 B 101번, #194)
--
-- 사용자당 진행 중이거나 예정인 부재는 1건이라 user_id를 기본 키로 둡니다. 다시 설정하면 그 행을 바꾸고, 해제하면 행을 지웁니다.
-- 기간이 끝난 행은 남아 있어도 조회할 때 ends_at과 서버 시각을 비교해 없는 것으로 봅니다(자동 해제). 설정·해제 기록은 감사 로그에 남습니다.
-- 되돌리기: 202612181730_user_absences.down.sql

CREATE TABLE user_absences (
  user_id uuid PRIMARY KEY,
  starts_at timestamp with time zone NOT NULL,
  ends_at timestamp with time zone NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT user_absences_period_check CHECK (ends_at > starts_at)
);

ALTER TABLE user_absences ADD CONSTRAINT user_absences_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES users (id);
