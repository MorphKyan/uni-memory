CREATE TABLE admin_sessions (
  token_hash text PRIMARY KEY,
  generation text NOT NULL,
  csrf text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX admin_sessions_expiry ON admin_sessions (expires_at);

CREATE TABLE admin_login_limits (
  source inet PRIMARY KEY,
  attempts integer NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX admin_login_limits_expiry ON admin_login_limits (expires_at);

CREATE TABLE admin_login_backoff (
  singleton boolean PRIMARY KEY CHECK (singleton),
  failures integer NOT NULL,
  expires_at timestamptz NOT NULL,
  retry_at timestamptz NOT NULL
);

CREATE TABLE admin_totp_state (
  secret_id text PRIMARY KEY,
  last_step bigint NOT NULL
);
