CREATE INDEX memory_events_by_memory ON memory_events (memory_id, id);
CREATE INDEX idempotency_by_memory ON idempotency (memory_id);
