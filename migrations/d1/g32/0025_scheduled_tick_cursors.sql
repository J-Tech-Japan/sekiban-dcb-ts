-- SDT-G178 scheduled tick cursors and pending settlements.
-- Apply before upgrading the runtime.

CREATE TABLE serialized_dcb_pending_settlements (
  service_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  suid TEXT NOT NULL COLLATE BINARY,
  expected_paths TEXT NOT NULL,
  observed_paths TEXT NOT NULL,
  first_observed_at INTEGER NOT NULL,
  lag_bound_ms INTEGER NOT NULL,
  PRIMARY KEY (service_id, event_id)
);

CREATE TABLE serialized_dcb_scheduled_tick_cursors (
  service_id TEXT PRIMARY KEY,
  stabilize_event_id TEXT,
  live_poll_tag TEXT,
  live_poll_projector TEXT
);
