CREATE TABLE serialized_dcb_completeness_tick_lease (
  service_id TEXT NOT NULL PRIMARY KEY,
  holder_token TEXT,
  expires_at INTEGER NOT NULL,
  min_next_at INTEGER NOT NULL,
  health_generation INTEGER NOT NULL DEFAULT 0
);

-- Fence publication against every non-STALE health write, including a
-- detector failure from another Worker or a write with the same timestamp.
CREATE TRIGGER serialized_dcb_completeness_tick_health_insert
AFTER INSERT ON serialized_dcb_completeness_scanner_health
WHEN NEW.status <> 'STALE'
BEGIN
  UPDATE serialized_dcb_completeness_tick_lease
     SET health_generation = health_generation + 1
   WHERE service_id = NEW.service_id;
END;

CREATE TRIGGER serialized_dcb_completeness_tick_health_update
AFTER UPDATE ON serialized_dcb_completeness_scanner_health
WHEN NEW.status <> 'STALE'
BEGIN
  UPDATE serialized_dcb_completeness_tick_lease
     SET health_generation = health_generation + 1
   WHERE service_id = NEW.service_id;
END;
