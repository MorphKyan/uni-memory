CREATE TABLE journal_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  theme text,
  repo_id text
);

CREATE TABLE journal_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid REFERENCES journal_events(id),
  occurred_on date NOT NULL,
  occurred_time time(0),
  content text NOT NULL,
  version integer NOT NULL DEFAULT 1
);

CREATE INDEX journal_records_by_day
  ON journal_records (occurred_on DESC, (coalesce(occurred_time, time '00:00')) DESC, id DESC);
CREATE INDEX journal_records_by_event
  ON journal_records (event_id, occurred_on DESC, (coalesce(occurred_time, time '00:00')) DESC, id DESC);

CREATE TABLE journal_writes (
  key uuid PRIMARY KEY,
  request_hash text NOT NULL,
  record_id uuid NOT NULL REFERENCES journal_records(id),
  event_id uuid REFERENCES journal_events(id),
  version integer NOT NULL
);
