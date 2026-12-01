DROP TABLE admin_password;
CREATE INDEX memories_key_trgm ON memories USING gin(key gin_trgm_ops);
CREATE INDEX index_jobs_ready ON index_jobs (available_at, memory_id) WHERE NOT failed;
