-- SDT-G165 sound incremental completeness. Apply before deploying the G165 runtime.

ALTER TABLE serialized_dcb_completeness_scanner_health
  ADD COLUMN resume_eligible INTEGER NOT NULL DEFAULT 0 CHECK (resume_eligible IN (0, 1));
ALTER TABLE serialized_dcb_completeness_scanner_health
  ADD COLUMN checkpoint_provenance TEXT CHECK (checkpoint_provenance IS NULL OR checkpoint_provenance IN ('v2-full', 'v2-incremental'));
ALTER TABLE serialized_dcb_completeness_scanner_health
  ADD COLUMN last_proof_refresh_at INTEGER;
ALTER TABLE serialized_dcb_completeness_scanner_health
  ADD COLUMN expected_tag_domain TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(expected_tag_domain) AND json_type(expected_tag_domain) = 'array');
ALTER TABLE serialized_dcb_completeness_scanner_health
  ADD COLUMN expected_tag_domain_valid INTEGER NOT NULL DEFAULT 1 CHECK (expected_tag_domain_valid IN (0, 1));
ALTER TABLE serialized_dcb_completeness_scanner_health
  ADD COLUMN block_class TEXT CHECK (block_class IS NULL OR block_class IN ('suffix', 'contradiction', 'source', 'malformed', 'unknown'));
ALTER TABLE serialized_dcb_completeness_scanner_health
  ADD COLUMN invalidation_epoch INTEGER NOT NULL DEFAULT 0;

-- Existing proofs receive their v1 snapshot domain, but never resume until a
-- successful v2 full audit. A prior proof with an unreadable snapshot is kept
-- distinguishable from the legitimate empty domain and therefore fails closed.
-- Readable seed requires the exact v1 schema and every snapshot entry well-formed;
-- a junk object that merely has a snapshots array must not mark the domain valid.
UPDATE serialized_dcb_completeness_scanner_health
   SET last_proof_refresh_at = last_full_scan_at,
       resume_eligible = 0,
       checkpoint_provenance = NULL,
       expected_tag_domain = CASE
         WHEN cursor_json IS NOT NULL
          AND json_valid(cursor_json)
          AND json_type(cursor_json) = 'object'
          AND json_extract(cursor_json, '$.schema') = 'sdt-g58-settled-frontier/v1'
          AND json_type(cursor_json, '$.snapshots') = 'array'
          AND NOT EXISTS (
            SELECT 1
              FROM json_each(cursor_json, '$.snapshots') AS snap
             WHERE snap.type IS NOT 'object'
                OR json_type(snap.value, '$.tag') IS NOT 'text'
                OR length(json_extract(snap.value, '$.tag')) = 0
                OR json_type(snap.value, '$.serviceId') IS NOT 'text'
                OR length(json_extract(snap.value, '$.serviceId')) = 0
                OR json_extract(snap.value, '$.serviceId')
                    IS NOT serialized_dcb_completeness_scanner_health.service_id
                OR json_type(snap.value, '$.upperBoundSequence') IS NOT 'integer'
                OR json_extract(snap.value, '$.upperBoundSequence') < 0
          )
         THEN COALESCE((
           SELECT json_group_array(tag)
             FROM (
               SELECT DISTINCT json_extract(value, '$.tag') AS tag
                 FROM json_each(cursor_json, '$.snapshots')
                ORDER BY tag COLLATE BINARY
             )
         ), '[]')
         ELSE '[]'
       END,
       expected_tag_domain_valid = CASE
         WHEN last_full_scan_at IS NULL THEN 1
         WHEN cursor_json IS NOT NULL
          AND json_valid(cursor_json)
          AND json_type(cursor_json) = 'object'
          AND json_extract(cursor_json, '$.schema') = 'sdt-g58-settled-frontier/v1'
          AND json_type(cursor_json, '$.snapshots') = 'array'
          AND NOT EXISTS (
            SELECT 1
              FROM json_each(cursor_json, '$.snapshots') AS snap
             WHERE snap.type IS NOT 'object'
                OR json_type(snap.value, '$.tag') IS NOT 'text'
                OR length(json_extract(snap.value, '$.tag')) = 0
                OR json_type(snap.value, '$.serviceId') IS NOT 'text'
                OR length(json_extract(snap.value, '$.serviceId')) = 0
                OR json_extract(snap.value, '$.serviceId')
                    IS NOT serialized_dcb_completeness_scanner_health.service_id
                OR json_type(snap.value, '$.upperBoundSequence') IS NOT 'integer'
                OR json_extract(snap.value, '$.upperBoundSequence') < 0
          ) THEN 1
         ELSE 0
       END;

CREATE TABLE serialized_dcb_completeness_tag_state (
  service_id TEXT NOT NULL,
  partition_tag TEXT NOT NULL COLLATE BINARY,
  bound_sequence INTEGER NOT NULL,
  bound_event_id TEXT,
  bound_event_digest TEXT,
  last_contact_at INTEGER NOT NULL,
  block_class TEXT CHECK (block_class IS NULL OR block_class IN ('suffix', 'contradiction', 'source', 'malformed', 'unknown')),
  PRIMARY KEY (service_id, partition_tag)
);

CREATE TABLE serialized_dcb_completeness_full_audit_ledger (
  service_id TEXT NOT NULL PRIMARY KEY,
  scanner_version TEXT NOT NULL,
  audit_start_snapshot TEXT NOT NULL CHECK (json_valid(audit_start_snapshot)),
  expected_tag_domain TEXT NOT NULL CHECK (json_valid(expected_tag_domain) AND json_type(expected_tag_domain) = 'array'),
  invalidation_epoch INTEGER NOT NULL,
  audit_started_at INTEGER NOT NULL,
  next_partition_index INTEGER NOT NULL,
  completed_tags_json TEXT NOT NULL CHECK (json_valid(completed_tags_json) AND json_type(completed_tags_json) = 'array'),
  scanned_obligations INTEGER NOT NULL,
  finding_count INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- The domain is independent of the resume cursor and can only grow. Manual
-- recovery of an unreadable migrated domain must explicitly supply a superset.
CREATE TRIGGER serialized_dcb_completeness_domain_union_only
BEFORE UPDATE OF expected_tag_domain ON serialized_dcb_completeness_scanner_health
WHEN EXISTS (
  SELECT 1 FROM json_each(OLD.expected_tag_domain) AS prior
   WHERE NOT EXISTS (
     SELECT 1 FROM json_each(NEW.expected_tag_domain) AS next
      WHERE next.value = prior.value
   )
)
BEGIN
  SELECT RAISE(ABORT, 'completeness_expected_tag_domain_shrink');
END;

-- invalidation_epoch is not the lease generation. It advances exactly for a
-- disproved/unreadable proof or a scanner semantic change.
CREATE TRIGGER serialized_dcb_completeness_invalidation_required
BEFORE UPDATE ON serialized_dcb_completeness_scanner_health
WHEN (
  NEW.status IN ('FAILED', 'UNKNOWN')
  OR (NEW.status = 'BLOCK' AND NEW.block_class = 'contradiction')
  OR NEW.scanner_version <> OLD.scanner_version
) AND NEW.invalidation_epoch <= OLD.invalidation_epoch
BEGIN
  SELECT RAISE(ABORT, 'completeness_invalidation_epoch_required');
END;

CREATE TRIGGER serialized_dcb_completeness_invalidation_insert_required
BEFORE INSERT ON serialized_dcb_completeness_scanner_health
WHEN (NEW.status IN ('FAILED', 'UNKNOWN') OR (NEW.status = 'BLOCK' AND NEW.block_class = 'contradiction'))
 AND NEW.invalidation_epoch = 0
BEGIN
  SELECT RAISE(ABORT, 'completeness_invalidation_epoch_required');
END;

CREATE TRIGGER serialized_dcb_completeness_invalidation_only
BEFORE UPDATE OF invalidation_epoch ON serialized_dcb_completeness_scanner_health
WHEN NEW.invalidation_epoch > OLD.invalidation_epoch
 AND NOT (
   NEW.status IN ('FAILED', 'UNKNOWN')
   OR (NEW.status = 'BLOCK' AND NEW.block_class = 'contradiction')
   OR NEW.scanner_version <> OLD.scanner_version
 )
BEGIN
  SELECT RAISE(ABORT, 'completeness_invalidation_epoch_unexpected');
END;

CREATE TRIGGER serialized_dcb_completeness_ledger_invalidate
AFTER UPDATE OF invalidation_epoch ON serialized_dcb_completeness_scanner_health
WHEN NEW.invalidation_epoch > OLD.invalidation_epoch
BEGIN
  DELETE FROM serialized_dcb_completeness_full_audit_ledger WHERE service_id = NEW.service_id;
END;

-- Global proof facts are append-only. Silent loss or mutation below a proven
-- bound must abort instead of waiting for the next audit-age window.
CREATE TRIGGER serialized_dcb_global_receipts_no_update
BEFORE UPDATE ON serialized_dcb_global_receipts
BEGIN
  SELECT RAISE(ABORT, 'global_completeness_receipt_append_only');
END;
CREATE TRIGGER serialized_dcb_global_receipts_no_delete
BEFORE DELETE ON serialized_dcb_global_receipts
BEGIN
  SELECT RAISE(ABORT, 'global_completeness_receipt_append_only');
END;
CREATE TRIGGER serialized_dcb_global_memberships_no_update
BEFORE UPDATE ON serialized_dcb_global_memberships
BEGIN
  SELECT RAISE(ABORT, 'global_completeness_membership_append_only');
END;
CREATE TRIGGER serialized_dcb_global_memberships_no_delete
BEFORE DELETE ON serialized_dcb_global_memberships
BEGIN
  SELECT RAISE(ABORT, 'global_completeness_membership_append_only');
END;
CREATE TRIGGER serialized_dcb_events_no_update
BEFORE UPDATE ON dcb_events
BEGIN
  SELECT RAISE(ABORT, 'global_completeness_event_append_only');
END;
CREATE TRIGGER serialized_dcb_events_no_delete
BEFORE DELETE ON dcb_events
BEGIN
  SELECT RAISE(ABORT, 'global_completeness_event_append_only');
END;
CREATE TRIGGER serialized_dcb_source_partitions_max_only
BEFORE UPDATE OF last_obligation_sequence ON serialized_dcb_source_partitions
WHEN NEW.last_obligation_sequence < OLD.last_obligation_sequence
BEGIN
  SELECT RAISE(ABORT, 'global_completeness_partition_watermark_regression');
END;
