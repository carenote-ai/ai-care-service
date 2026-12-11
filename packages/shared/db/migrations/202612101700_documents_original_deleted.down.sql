-- 202612101700_documents_original_deleted 되돌리기. S3에서 이미 지운 파일은 돌아오지 않습니다(표시만 사라짐).
ALTER TABLE documents DROP COLUMN original_deleted_at;
