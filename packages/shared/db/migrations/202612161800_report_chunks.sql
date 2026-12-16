-- 202612161800_report_chunks: 보고서 챗봇의 검색 조각과 임베딩 (명세 07장 4-9·5, 08 F-CHAT-01, 이슈 #165)
--
-- 승인된 원본과 보호자에게 전달된 보호자용 전달본만 가명으로 바꿔 넣습니다. 새 판이 생기면 같은 모델의 이전 판 조각을 지웁니다.
-- vector 확장: RDS에서는 db-init Job이 먼저 켜고(앱 계정에는 권한이 없음) 아래 줄은 아무 일도 하지 않습니다. 시험이 만든 DB에서는 이 줄이 만듭니다(부록 B 255번).
-- HNSW 색인은 조각 수와 관계없이 처음부터 만듭니다(G-27, 부록 B 145번). 쓸지는 검색(#166)이 정합니다.
-- 되돌리기: 202612161800_report_chunks.down.sql

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE report_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  report_id uuid NOT NULL,
  revision integer NOT NULL,
  recipient_id uuid NOT NULL,
  report_type text NOT NULL,
  report_date date NOT NULL,
  audience text NOT NULL,
  guardian_user_id uuid,
  section integer NOT NULL,
  seq integer NOT NULL,
  content_pseudo text NOT NULL,
  embedding vector(1024) NOT NULL,
  embedding_model text NOT NULL,
  embedding_dim integer NOT NULL,
  CONSTRAINT report_chunks_report_type_check CHECK (report_type IN ('DAILY', 'INCIDENT')),
  CONSTRAINT report_chunks_audience_check CHECK (audience IN ('INTERNAL', 'GUARDIAN')),
  CONSTRAINT report_chunks_guardian_check CHECK ((audience = 'GUARDIAN') = (guardian_user_id IS NOT NULL))
);
ALTER TABLE report_chunks ADD CONSTRAINT report_chunks_report_id_reports_id_fk FOREIGN KEY (report_id) REFERENCES reports (id);
ALTER TABLE report_chunks ADD CONSTRAINT report_chunks_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
ALTER TABLE report_chunks ADD CONSTRAINT report_chunks_guardian_user_id_users_id_fk FOREIGN KEY (guardian_user_id) REFERENCES users (id);
CREATE INDEX report_chunks_recipient_id_audience_guardian_user_id_idx ON report_chunks (recipient_id, audience, guardian_user_id);
CREATE INDEX report_chunks_report_id_audience_guardian_user_id_idx ON report_chunks (report_id, audience, guardian_user_id);
CREATE INDEX report_chunks_embedding_hnsw_idx ON report_chunks USING hnsw (embedding vector_cosine_ops);
CREATE TRIGGER report_chunks_set_updated_at BEFORE UPDATE ON report_chunks FOR EACH ROW EXECUTE FUNCTION set_updated_at();
