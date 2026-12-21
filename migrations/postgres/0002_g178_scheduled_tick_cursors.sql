-- SDT-G178 scheduled tick cursors and pending settlements.
-- PostgresEventStore also creates these tables during initialize.

CREATE TABLE IF NOT EXISTS serialized_dcb_pending_settlements (
  service_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  suid TEXT NOT NULL,
  expected_paths JSONB NOT NULL,
  observed_paths JSONB NOT NULL,
  first_observed_at BIGINT NOT NULL,
  lag_bound_ms BIGINT NOT NULL,
  PRIMARY KEY (service_id, event_id)
);

CREATE TABLE IF NOT EXISTS serialized_dcb_scheduled_tick_cursors (
  service_id TEXT PRIMARY KEY,
  stabilize_event_id TEXT,
  live_poll_tag TEXT,
  live_poll_projector TEXT
);
