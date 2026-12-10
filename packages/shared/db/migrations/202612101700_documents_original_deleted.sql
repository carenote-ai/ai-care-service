-- 202612101700_documents_original_deleted: 보존 기간이 지나 S3에서 지운 업로드 PDF 원본의 표시 (명세 07장 4-6·6, 02 F-OPS-04, #153 할 일 7)
--
-- documents.original_deleted_at: 정기 작업이 원본(storage_key)과 추출 텍스트(text_storage_key)를 S3에서 지운 시각.
-- 값이 있으면 다음 정기 작업이 다시 찾지 않습니다. storage_key는 비울 수 없는 칸이라 그대로 둡니다.
-- 기존 행은 모두 null(아직 지우지 않음)입니다.
-- 되돌리기: 202612101700_documents_original_deleted.down.sql

ALTER TABLE documents ADD COLUMN original_deleted_at timestamp with time zone;
