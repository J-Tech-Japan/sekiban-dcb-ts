import type { DownstreamOutboxMessage } from "../downstream/types";
import { scopeIdFor } from "../scope/ScopeName";
import {
  G44_SCANNER_VERSION,
  G44_HEALTH_STALE_AFTER_MS,
  HARD_AUDIT_AGE_MS,
  SOFT_AUDIT_AGE_MS,
  type GlobalCompletenessHealth,
  type GlobalCompletenessCoverage,
  type GlobalCompletenessHealthRecord,
  type GlobalCompletenessScanResult,
  type GlobalCompletenessTickResult,
  type GlobalCompletenessTickSkipReason,
  type SourceObligationFact,
  type SourceObligationPage,
  type SourcePartitionSnapshot,
} from "./types";

type D1Row = Record<string, unknown>;

const PAGE_SIZE = 64;
const TICK_MIN_INTERVAL_MS = 10_000;
const LEASE_TTL_MS = 5 * 60_000;
const DEFAULT_FULL_AUDIT_PARTITION_BUDGET = 16;
const DEFAULT_CONTACT_BUDGET = 16;
const D1_NOW_MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const OWNS_LEASE = `service_id = ? AND holder_token = ? AND health_generation = ? AND expires_at > ${D1_NOW_MS}`;
const CURSOR_V2_SCHEMA = "sdt-g165-completeness-cursor/v2";

interface CompletenessLease {
  readonly token: string;
  readonly healthGeneration: number;
}

class CompletenessTickSkipped extends Error {
  constructor(readonly reason: GlobalCompletenessTickSkipReason) {
    super(reason);
  }
}

class ProofContradiction extends Error {}

interface SettledCursorV1 {
  readonly schema: "sdt-g58-settled-frontier/v1";
  readonly snapshots: readonly SourcePartitionSnapshot[];
  readonly frontierSuid: string | null;
}

interface CompletenessCursorTag {
  readonly tag: string;
  readonly boundSequence: number;
  readonly boundEventId: string | null;
  readonly boundDigest: string | null;
}

interface CompletenessCursorV2 {
  readonly schema: typeof CURSOR_V2_SCHEMA;
  readonly serviceId: string;
  readonly scannerVersion: string;
  readonly provenBy: "v2-full" | "v2-incremental";
  readonly lastFullAuditAt: number;
  readonly lastProofRefreshAt: number;
  readonly tags: readonly CompletenessCursorTag[];
  readonly frontierSuid: string | null;
}

interface ExtendedHealthState {
  readonly exists: boolean;
  readonly scannerVersion: string;
  readonly status: GlobalCompletenessHealth;
  readonly cursorJson: string | null;
  readonly lastFullScanAt: number | null;
  readonly lastProofRefreshAt: number | null;
  readonly lastError: string | null;
  readonly updatedAt: number;
  readonly resumeEligible: boolean;
  readonly checkpointProvenance: "v2-full" | "v2-incremental" | null;
  readonly expectedTagDomain: readonly string[];
  readonly expectedTagDomainValid: boolean;
  readonly blockClass: "suffix" | "contradiction" | "source" | "malformed" | "unknown" | null;
  readonly invalidationEpoch: number;
}

interface FullAuditLedger {
  readonly scannerVersion: string;
  readonly snapshots: readonly SourcePartitionSnapshot[];
  readonly expectedTagDomain: readonly string[];
  readonly invalidationEpoch: number;
  readonly auditStartedAt: number;
  readonly nextPartitionIndex: number;
  readonly completedTags: readonly CompletenessCursorTag[];
  readonly scannedObligations: number;
  readonly findingCount: number;
}

interface PartitionWalk {
  readonly cursorTag: CompletenessCursorTag;
  readonly scannedObligations: number;
  readonly findingCount: number;
  readonly suffixFindingCount: number;
}

interface TagSourceStub {
  fetch(request: Request): Promise<Response>;
}

interface CompletenessFindingInput {
  readonly identity: string;
  readonly type: string;
  readonly partitionTag: string | null;
  readonly obligationSequence: number | null;
  readonly eventId: string | null;
  readonly eventDigest: string | null;
}

/** Test seams keep time and bounded-ledger behavior deterministic. */
export interface GlobalCompletenessReconcilerOptions {
  readonly globalReceiptMatcher?: (
    serviceId: string,
    tag: string,
    obligation: SourceObligationFact,
  ) => Promise<boolean>;
  readonly clock?: Readonly<{ now(): number }>;
  readonly fullAuditPartitionBudget?: number;
  readonly contactBudget?: number;
}

function asString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`G44 ${name} must be a non-empty string`);
  return value;
}

function asNullableString(value: unknown, name: string): string | null {
  return value === null || value === undefined ? null : asString(value, name);
}

function asNumber(value: unknown, name: string): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(`G44 ${name} must be a non-negative safe integer`);
  return number;
}

function asNullableNumber(value: unknown, name: string): number | null {
  return value === null || value === undefined ? null : asNumber(value, name);
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : String(error);
}

function leaseStorageSkip(error: unknown): CompletenessTickSkipped {
  return new CompletenessTickSkipped(
    /no such table: (?:main\.)?serialized_dcb_completeness_tick_lease\b/i.test(errorText(error))
      ? "lease_storage_missing"
      : "lease_storage_error",
  );
}

function parseStringArray(json: unknown): string[] | null {
  if (typeof json !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === "string" && entry.length > 0)) return null;
    const sorted = [...new Set(parsed)].sort((left, right) => left.localeCompare(right));
    return sorted.length === parsed.length ? sorted : null;
  } catch {
    return null;
  }
}

function unionTags(...domains: readonly (readonly string[])[]): string[] {
  return [...new Set(domains.flat())].sort((left, right) => left.localeCompare(right));
}

function isSubset(subset: readonly string[], superset: readonly string[]): boolean {
  const available = new Set(superset);
  return subset.every((tag) => available.has(tag));
}

function settledCursorV1FromJson(cursorJson: string | null): SettledCursorV1 | null {
  if (cursorJson === null) return null;
  try {
    const parsed: unknown = JSON.parse(cursorJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const candidate = parsed as Record<string, unknown>;
    if (candidate.schema !== "sdt-g58-settled-frontier/v1" || !Array.isArray(candidate.snapshots)) return null;
    const snapshots: SourcePartitionSnapshot[] = [];
    for (const raw of candidate.snapshots) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
      const snapshot = raw as Record<string, unknown>;
      if (typeof snapshot.serviceId !== "string" || snapshot.serviceId.length === 0 ||
        typeof snapshot.tag !== "string" || snapshot.tag.length === 0 ||
        !Number.isSafeInteger(snapshot.upperBoundSequence) || (snapshot.upperBoundSequence as number) < 0) return null;
      snapshots.push({
        serviceId: snapshot.serviceId,
        tag: snapshot.tag,
        upperBoundSequence: snapshot.upperBoundSequence as number,
      });
    }
    const frontierSuid = candidate.frontierSuid;
    if (frontierSuid !== null && (typeof frontierSuid !== "string" || frontierSuid.length === 0)) return null;
    return { schema: "sdt-g58-settled-frontier/v1", snapshots, frontierSuid: frontierSuid as string | null };
  } catch {
    return null;
  }
}

function cursorV2FromJson(cursorJson: string | null): CompletenessCursorV2 | null {
  if (cursorJson === null) return null;
  try {
    const parsed: unknown = JSON.parse(cursorJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const candidate = parsed as Record<string, unknown>;
    if (candidate.schema !== CURSOR_V2_SCHEMA || typeof candidate.serviceId !== "string" || candidate.serviceId.length === 0 ||
      typeof candidate.scannerVersion !== "string" || candidate.scannerVersion.length === 0 ||
      (candidate.provenBy !== "v2-full" && candidate.provenBy !== "v2-incremental") ||
      !Number.isSafeInteger(candidate.lastFullAuditAt) || (candidate.lastFullAuditAt as number) < 0 ||
      !Number.isSafeInteger(candidate.lastProofRefreshAt) || (candidate.lastProofRefreshAt as number) < 0 ||
      !Array.isArray(candidate.tags)) return null;
    const tags: CompletenessCursorTag[] = [];
    const identities = new Set<string>();
    for (const raw of candidate.tags) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
      const tag = raw as Record<string, unknown>;
      if (typeof tag.tag !== "string" || tag.tag.length === 0 || identities.has(tag.tag) ||
        !Number.isSafeInteger(tag.boundSequence) || (tag.boundSequence as number) < 0) return null;
      const boundSequence = tag.boundSequence as number;
      const boundEventId = tag.boundEventId;
      const boundDigest = tag.boundDigest;
      if (boundSequence === 0) {
        if (boundEventId !== null || boundDigest !== null) return null;
      } else if (typeof boundEventId !== "string" || boundEventId.length === 0 ||
        typeof boundDigest !== "string" || !/^[0-9a-f]{64}$/.test(boundDigest)) return null;
      identities.add(tag.tag);
      tags.push({ tag: tag.tag, boundSequence, boundEventId: boundEventId as string | null, boundDigest: boundDigest as string | null });
    }
    const frontierSuid = candidate.frontierSuid;
    if (frontierSuid !== null && (typeof frontierSuid !== "string" || frontierSuid.length === 0)) return null;
    return {
      schema: CURSOR_V2_SCHEMA,
      serviceId: candidate.serviceId,
      scannerVersion: candidate.scannerVersion,
      provenBy: candidate.provenBy,
      lastFullAuditAt: candidate.lastFullAuditAt as number,
      lastProofRefreshAt: candidate.lastProofRefreshAt as number,
      tags,
      frontierSuid: frontierSuid as string | null,
    };
  } catch {
    return null;
  }
}

function settledFrontierFromCursor(cursorJson: string | null): string | null {
  return cursorV2FromJson(cursorJson)?.frontierSuid ?? settledCursorV1FromJson(cursorJson)?.frontierSuid ?? null;
}

function cursorIncludesObligation(
  cursorJson: string | null,
  serviceId: string,
  tag: string,
  obligationSequence: number,
): boolean {
  const v2 = cursorV2FromJson(cursorJson);
  if (v2 !== null) {
    return v2.serviceId === serviceId && v2.tags.some((entry) =>
      entry.tag === tag && obligationSequence <= entry.boundSequence);
  }
  const v1 = settledCursorV1FromJson(cursorJson);
  return v1 !== null && v1.snapshots.some((snapshot) =>
    snapshot.serviceId === serviceId && snapshot.tag === tag && obligationSequence <= snapshot.upperBoundSequence);
}

/** Ledger row only. Health, cursor JSON, and finishFullAudit stay on the plain scanner version. */
const BELOW_BOUND_LEDGER_MARKER = "+below-bound-v1";

function markedLedgerScannerVersion(scannerVersion: string): string {
  return `${scannerVersion}${BELOW_BOUND_LEDGER_MARKER}`;
}

function ledgerScannerVersionAccepted(scannerVersion: string, ledgerVersion: string): boolean {
  return ledgerVersion === scannerVersion || ledgerVersion === markedLedgerScannerVersion(scannerVersion);
}

/**
 * A.2 authority only. Status, lastError, updated_at, and hard audit age are not part of this check.
 * `expectedTagDomainValid` must already mean the stored flag is true and the domain JSON parsed.
 */
function retainedAuthorityCursor(
  scannerVersion: string,
  input: Readonly<{
    resumeEligible: boolean;
    checkpointProvenance: string | null;
    healthScannerVersion: string;
    expectedTagDomainValid: boolean;
    cursorJson: string | null;
  }>,
): CompletenessCursorV2 | null {
  if (!input.resumeEligible) return null;
  if (input.checkpointProvenance !== "v2-full" && input.checkpointProvenance !== "v2-incremental") return null;
  if (input.healthScannerVersion !== scannerVersion || !input.expectedTagDomainValid) return null;
  const cursor = cursorV2FromJson(input.cursorJson);
  if (cursor === null || cursor.provenBy !== input.checkpointProvenance || cursor.scannerVersion !== scannerVersion) {
    return null;
  }
  return cursor;
}

function findingIdentity(serviceId: string, tag: string, obligation: SourceObligationFact): string {
  return `SOURCE_RECEIPT_ABSENT|${serviceId}|${tag}|${obligation.obligationSequence}|${obligation.eventId}|${obligation.eventDigest}`;
}

function sourceUnavailableIdentity(serviceId: string, tag: string): string {
  return `SOURCE_PARTITION_UNAVAILABLE|${serviceId}|${tag}`;
}

function scannerFailureIdentity(serviceId: string): string {
  return `GLOBAL_SCANNER_FAILURE|${serviceId}`;
}

function isObligationStatus(value: unknown): value is SourceObligationFact["status"] {
  return value === "pending" || value === "acknowledged" || value === "poison";
}

function sourcePageFrom(value: unknown): SourceObligationPage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("source_page_invalid_response");
  const page = value as Record<string, unknown>;
  if (!Array.isArray(page.rows)) throw new Error("source_page_invalid_rows");
  const rows: SourceObligationFact[] = page.rows.map((raw) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("source_page_invalid_row");
    const row = raw as Record<string, unknown>;
    if (!Array.isArray(row.declaredTagSet) || !row.declaredTagSet.every((entry) => typeof entry === "string") ||
      !Array.isArray(row.localCommittedMembership) || row.localCommittedMembership.length !== 1 ||
      typeof row.canonicalBytesBase64 !== "string" || typeof row.eventDigest !== "string" ||
      !/^[0-9a-f]{64}$/.test(row.eventDigest) || !isObligationStatus(row.status)) {
      throw new Error("source_page_invalid_obligation_fact");
    }
    const membership = row.localCommittedMembership[0];
    if (typeof membership !== "object" || membership === null || Array.isArray(membership)) throw new Error("source_page_invalid_membership");
    const parsedMembership = membership as Record<string, unknown>;
    return {
      obligationSequence: asNumber(row.obligationSequence, "source_page.obligationSequence"),
      eventId: asString(row.eventId, "source_page.eventId"),
      eventDigest: asString(row.eventDigest, "source_page.eventDigest"),
      canonicalBytesBase64: asString(row.canonicalBytesBase64, "source_page.canonicalBytesBase64"),
      declaredTagSet: row.declaredTagSet as string[],
      localCommittedMembership: [{
        serviceId: asString(parsedMembership.serviceId, "source_page.membership.serviceId"),
        eventId: asString(parsedMembership.eventId, "source_page.membership.eventId"),
        tag: asString(parsedMembership.tag, "source_page.membership.tag"),
      }],
      status: row.status,
    };
  });
  if (typeof page.hasMore !== "boolean") throw new Error("source_page.invalid_has_more");
  return {
    serviceId: asString(page.serviceId, "source_page.serviceId"),
    tag: asString(page.tag, "source_page.tag"),
    upperBoundSequence: asNumber(page.upperBoundSequence, "source_page.upperBoundSequence"),
    observedMaxSequence: asNumber(page.observedMaxSequence, "source_page.observedMaxSequence"),
    afterSequence: asNumber(page.afterSequence, "source_page.afterSequence"),
    rows,
    hasMore: page.hasMore,
  };
}

/** Independent source-to-global completeness authority. */
export class GlobalCompletenessReconciler {
  constructor(
    private readonly database: D1Database,
    private readonly tags: DurableObjectNamespace,
    private readonly scannerVersion = G44_SCANNER_VERSION,
    private readonly options: GlobalCompletenessReconcilerOptions = {},
  ) {}

  /** Compatibility API: always performs a physical full scan. */
  async reconcile(serviceId: string, nowMs: number): Promise<GlobalCompletenessScanResult> {
    const tick = await this.runLeasedScan(serviceId, nowMs, 0, true);
    return tick.ran ? tick.scan : { kind: "FAILED", error: tick.reason };
  }

  async runTick(serviceId: string): Promise<GlobalCompletenessTickResult> {
    const nowMs = this.options.clock?.now() ?? Date.now();
    return this.runLeasedScan(serviceId, nowMs, TICK_MIN_INTERVAL_MS, false);
  }

  private async runLeasedScan(
    serviceId: string,
    nowMs: number,
    minIntervalMs: number,
    forcePhysicalFull: boolean,
  ): Promise<GlobalCompletenessTickResult> {
    const token = crypto.randomUUID();
    try {
      let lease = await this.acquireLease(serviceId, token, minIntervalMs);
      try {
        if (!(await this.hasIncrementalSchema())) {
          return { ran: true, scan: await this.scanLegacyFull(serviceId, nowMs, lease) };
        }
        let state = await this.readStateAfterLease(serviceId, lease, nowMs);
        if (state.exists && state.scannerVersion !== this.scannerVersion) {
          await this.invalidateScannerVersion(serviceId, state, lease, nowMs);
          lease = await this.refreshLease(serviceId, lease.token);
          state = await this.readStateAfterLease(serviceId, lease, nowMs);
        }
        if (forcePhysicalFull) {
          return { ran: true, scan: await this.scanPhysicalFull(serviceId, nowMs, lease, state) };
        }
        return { ran: true, scan: await this.scanIncrementalOrFull(serviceId, nowMs, lease, state) };
      } finally {
        await this.releaseLease(serviceId, token);
      }
    } catch (error) {
      if (error instanceof CompletenessTickSkipped) return { ran: false, reason: error.reason };
      throw error;
    }
  }

  private async hasIncrementalSchema(): Promise<boolean> {
    const columns = await this.database.prepare(
      "SELECT name FROM pragma_table_info('serialized_dcb_completeness_scanner_health') WHERE name = 'resume_eligible'",
    ).all<{ name: string }>();
    return columns.results.length === 1;
  }

  private async releaseLease(serviceId: string, token: string): Promise<void> {
    try {
      await this.database.prepare(
        `UPDATE serialized_dcb_completeness_tick_lease SET holder_token = NULL, expires_at = 0
          WHERE service_id = ? AND holder_token = ?`,
      ).bind(serviceId, token).run();
    } catch {
      // D1 failure releases by TTL; token matching protects the successor.
    }
  }

  private async acquireLease(serviceId: string, token: string, minIntervalMs: number): Promise<CompletenessLease> {
    try {
      const row = await this.database.prepare(
        `INSERT INTO serialized_dcb_completeness_tick_lease (service_id, holder_token, expires_at, min_next_at)
         VALUES (?, ?, ${D1_NOW_MS} + ?, ${D1_NOW_MS} + ?)
         ON CONFLICT (service_id) DO UPDATE SET holder_token = excluded.holder_token,
           expires_at = excluded.expires_at, min_next_at = excluded.min_next_at
         WHERE (holder_token IS NULL OR expires_at <= ${D1_NOW_MS}) AND min_next_at <= ${D1_NOW_MS}
         RETURNING health_generation`,
      ).bind(serviceId, token, LEASE_TTL_MS, minIntervalMs).first<{ health_generation: number }>();
      if (row !== null) return { token, healthGeneration: row.health_generation };
      const state = await this.database.prepare(
        `SELECT holder_token IS NOT NULL AND expires_at > ${D1_NOW_MS} AS held
           FROM serialized_dcb_completeness_tick_lease WHERE service_id = ?`,
      ).bind(serviceId).first<{ held: number }>();
      throw new CompletenessTickSkipped(state?.held === 1 ? "lease_held" : "throttled");
    } catch (error) {
      throw error instanceof CompletenessTickSkipped ? error : leaseStorageSkip(error);
    }
  }

  private async refreshLease(serviceId: string, token: string): Promise<CompletenessLease> {
    const row = await this.database.prepare(
      `SELECT health_generation FROM serialized_dcb_completeness_tick_lease
        WHERE service_id = ? AND holder_token = ? AND expires_at > ${D1_NOW_MS}`,
    ).bind(serviceId, token).first<{ health_generation: number }>();
    if (row === null) throw new CompletenessTickSkipped("fence_rejected");
    return { token, healthGeneration: row.health_generation };
  }

  private async renewLease(serviceId: string, lease: CompletenessLease): Promise<void> {
    try {
      const result = await this.database.prepare(
        `UPDATE serialized_dcb_completeness_tick_lease SET expires_at = ${D1_NOW_MS} + ? WHERE ${OWNS_LEASE}`,
      ).bind(LEASE_TTL_MS, serviceId, lease.token, lease.healthGeneration).run();
      if (result.meta.changes !== 1) throw new CompletenessTickSkipped("fence_rejected");
    } catch (error) {
      throw error instanceof CompletenessTickSkipped ? error : leaseStorageSkip(error);
    }
  }

  private async readStateAfterLease(
    serviceId: string,
    lease: CompletenessLease,
    nowMs: number,
  ): Promise<ExtendedHealthState> {
    const row = await this.database.prepare(
      `SELECT lease.health_generation,
              health.service_id, health.scanner_version, health.status, health.cursor_json,
              health.last_full_scan_at, health.last_proof_refresh_at, health.last_error, health.updated_at,
              health.resume_eligible, health.checkpoint_provenance, health.expected_tag_domain,
              health.expected_tag_domain_valid, health.block_class, health.invalidation_epoch
         FROM serialized_dcb_completeness_tick_lease AS lease
         LEFT JOIN serialized_dcb_completeness_scanner_health AS health ON health.service_id = lease.service_id
        WHERE lease.service_id = ? AND lease.holder_token = ? AND lease.expires_at > ${D1_NOW_MS}`,
    ).bind(serviceId, lease.token).first<D1Row>();
    if (row === null || asNumber(row.health_generation, "lease.health_generation") !== lease.healthGeneration) {
      throw new CompletenessTickSkipped("fence_rejected");
    }
    if (row.service_id === null || row.service_id === undefined) {
      return {
        exists: false,
        scannerVersion: this.scannerVersion,
        status: "UNKNOWN",
        cursorJson: null,
        lastFullScanAt: null,
        lastProofRefreshAt: null,
        lastError: "scanner_has_never_run",
        updatedAt: nowMs,
        resumeEligible: false,
        checkpointProvenance: null,
        expectedTagDomain: [],
        expectedTagDomainValid: true,
        blockClass: null,
        invalidationEpoch: 0,
      };
    }
    const status = asString(row.status, "scanner_health.status") as GlobalCompletenessHealth;
    if (!["HEALTHY", "UNKNOWN", "FAILED", "STALE", "BLOCK", "UNSETTLED"].includes(status)) {
      throw new Error("scanner_health_status_invalid");
    }
    const domain = parseStringArray(row.expected_tag_domain);
    return {
      exists: true,
      scannerVersion: asString(row.scanner_version, "scanner_health.scanner_version"),
      status,
      cursorJson: asNullableString(row.cursor_json, "scanner_health.cursor_json"),
      lastFullScanAt: asNullableNumber(row.last_full_scan_at, "scanner_health.last_full_scan_at"),
      lastProofRefreshAt: asNullableNumber(row.last_proof_refresh_at, "scanner_health.last_proof_refresh_at"),
      lastError: asNullableString(row.last_error, "scanner_health.last_error"),
      updatedAt: asNumber(row.updated_at, "scanner_health.updated_at"),
      resumeEligible: row.resume_eligible === 1,
      checkpointProvenance: row.checkpoint_provenance === "v2-full" || row.checkpoint_provenance === "v2-incremental"
        ? row.checkpoint_provenance
        : null,
      expectedTagDomain: domain ?? [],
      expectedTagDomainValid: row.expected_tag_domain_valid === 1 && domain !== null,
      blockClass: ["suffix", "contradiction", "source", "malformed", "unknown"].includes(String(row.block_class))
        ? row.block_class as ExtendedHealthState["blockClass"]
        : null,
      invalidationEpoch: asNumber(row.invalidation_epoch, "scanner_health.invalidation_epoch"),
    };
  }

  private async invalidateScannerVersion(
    serviceId: string,
    state: ExtendedHealthState,
    lease: CompletenessLease,
    nowMs: number,
  ): Promise<void> {
    await this.writeExtendedHealth(serviceId, state, lease, {
      status: "UNKNOWN",
      cursorJson: null,
      lastFullScanAt: null,
      lastProofRefreshAt: state.lastProofRefreshAt,
      error: "scanner_version_changed",
      resumeEligible: false,
      checkpointProvenance: null,
      expectedTagDomain: state.expectedTagDomain,
      expectedTagDomainValid: state.expectedTagDomainValid,
      blockClass: "unknown",
      invalidating: true,
      nowMs,
    });
  }

  private async scanIncrementalOrFull(
    serviceId: string,
    nowMs: number,
    lease: CompletenessLease,
    state: ExtendedHealthState,
  ): Promise<GlobalCompletenessScanResult> {
    const ledger = await this.readLedger(serviceId);
    if (ledger !== null) {
      if (!ledgerScannerVersionAccepted(this.scannerVersion, ledger.scannerVersion) ||
        ledger.invalidationEpoch !== state.invalidationEpoch) {
        await this.deleteLedger(serviceId);
      } else if (nowMs - ledger.auditStartedAt > HARD_AUDIT_AGE_MS) {
        return this.restartExpiredLedger(serviceId, nowMs, lease, state);
      } else {
        return this.continueFullAudit(serviceId, nowMs, lease, state, ledger);
      }
    }

    const snapshots = await this.snapshotPartitions(serviceId /* read after lease */).catch(async (error: unknown) => {
      await this.publishInvalidHealth(serviceId, state, lease, "FAILED", errorText(error), nowMs, "unknown");
      return null;
    });
    if (snapshots === null) return { kind: "FAILED", error: "source_partition_registry_unreadable" };

    if (!state.expectedTagDomainValid && state.lastFullScanAt !== null) {
      await this.publishInvalidHealth(serviceId, state, lease, "UNKNOWN", "expected_tag_domain_unreadable", nowMs, "malformed");
      return { kind: "UNKNOWN", reason: "expected_tag_domain_unreadable" };
    }

    const cursor = cursorV2FromJson(state.cursorJson);
    if (!this.resumeAllowed(state, cursor, snapshots, nowMs)) {
      return this.startFullAudit(serviceId, snapshots, nowMs, lease, state);
    }

    const contacts = await this.incrementalContacts(serviceId, cursor, snapshots, nowMs);
    const contactBudget = this.positiveOption(this.options.contactBudget, DEFAULT_CONTACT_BUDGET);
    if (contacts.length > contactBudget) {
      return this.startFullAudit(serviceId, snapshots, nowMs, lease, state);
    }
    return this.scanIncremental(serviceId, snapshots, contacts, cursor, nowMs, lease, state);
  }

  private retainedTag(state: ExtendedHealthState, tag: string): CompletenessCursorTag | undefined {
    return retainedAuthorityCursor(this.scannerVersion, {
      resumeEligible: state.resumeEligible,
      checkpointProvenance: state.checkpointProvenance,
      healthScannerVersion: state.scannerVersion,
      expectedTagDomainValid: state.expectedTagDomainValid,
      cursorJson: state.cursorJson,
    })?.tags.find((entry) => entry.tag === tag);
  }

  private resumeAllowed(
    state: ExtendedHealthState,
    cursor: CompletenessCursorV2 | null,
    snapshots: readonly SourcePartitionSnapshot[],
    nowMs: number,
  ): cursor is CompletenessCursorV2 {
    if (!state.resumeEligible || cursor === null || cursor.scannerVersion !== this.scannerVersion ||
      cursor.provenBy !== state.checkpointProvenance || !state.expectedTagDomainValid ||
      state.lastFullScanAt === null || nowMs - state.lastFullScanAt > HARD_AUDIT_AGE_MS) return false;
    const statusAllows = state.status === "HEALTHY" ||
      (state.status === "STALE" && state.lastError === "scanner_proof_refresh_stale") ||
      (state.status === "BLOCK" && state.blockClass === "suffix");
    if (!statusAllows) return false;
    const startTags = snapshots.map((snapshot) => snapshot.tag);
    if (!isSubset(state.expectedTagDomain, startTags)) return false;
    const startByTag = new Map(snapshots.map((snapshot) => [snapshot.tag, snapshot.upperBoundSequence]));
    return cursor.tags.every((tag) => {
      const bound = startByTag.get(tag.tag);
      return bound !== undefined && bound >= tag.boundSequence;
    });
  }

  private async incrementalContacts(
    serviceId: string,
    cursor: CompletenessCursorV2,
    snapshots: readonly SourcePartitionSnapshot[],
    nowMs: number,
  ): Promise<SourcePartitionSnapshot[]> {
    const prior = new Map(cursor.tags.map((tag) => [tag.tag, tag]));
    const contacts = await this.database.prepare(
      `SELECT partition_tag, last_contact_at FROM serialized_dcb_completeness_tag_state WHERE service_id = ?`,
    ).bind(serviceId).all<{ partition_tag: string; last_contact_at: number }>();
    const contactedAt = new Map(contacts.results.map((row) => [row.partition_tag, row.last_contact_at]));
    return snapshots.filter((snapshot) => {
      const old = prior.get(snapshot.tag);
      return old === undefined || snapshot.upperBoundSequence > old.boundSequence ||
        nowMs - (contactedAt.get(snapshot.tag) ?? 0) >= SOFT_AUDIT_AGE_MS;
    });
  }

  private async scanIncremental(
    serviceId: string,
    snapshots: readonly SourcePartitionSnapshot[],
    contacts: readonly SourcePartitionSnapshot[],
    prior: CompletenessCursorV2,
    nowMs: number,
    lease: CompletenessLease,
    state: ExtendedHealthState,
  ): Promise<GlobalCompletenessScanResult> {
    const tags = new Map(prior.tags.map((tag) => [tag.tag, tag]));
    let scanned = 0;
    let suffixFindings = 0;
    try {
      for (const snapshot of contacts) {
        const previous = tags.get(snapshot.tag);
        const walked = await this.walkPartition(serviceId, snapshot, previous, nowMs, lease);
        scanned += walked.scannedObligations;
        suffixFindings += walked.suffixFindingCount;
        if (walked.suffixFindingCount === 0) {
          tags.set(snapshot.tag, walked.cursorTag);
          await this.writeTagState(serviceId, walked.cursorTag, nowMs, null);
        } else {
          await this.writeTagState(serviceId, previous ?? walked.cursorTag, nowMs, "suffix");
        }
      }
      const end = await this.snapshotPartitions(serviceId);
      this.assertStartPartitionsRetained(snapshots, end);
      this.assertNondecreasingBounds(snapshots, end);
      const domain = unionTags(state.expectedTagDomain, snapshots.map((snapshot) => snapshot.tag));
      if (suffixFindings > 0) {
        await this.writeExtendedHealth(serviceId, state, lease, {
          status: "BLOCK",
          cursorJson: state.cursorJson,
          lastFullScanAt: state.lastFullScanAt,
          lastProofRefreshAt: state.lastProofRefreshAt,
          error: "source present/global receipt absent in incremental suffix",
          resumeEligible: true,
          checkpointProvenance: state.checkpointProvenance,
          expectedTagDomain: domain,
          expectedTagDomainValid: true,
          blockClass: "suffix",
          invalidating: false,
          nowMs,
        });
        return { kind: "BLOCK", partitions: snapshots, findingCount: suffixFindings };
      }
      const orderedTags = [...tags.values()].sort((left, right) => left.tag.localeCompare(right.tag));
      const frontier = await this.advancedFrontier(serviceId, prior.frontierSuid, contacts);
      const cursor: CompletenessCursorV2 = {
        schema: CURSOR_V2_SCHEMA,
        serviceId,
        scannerVersion: this.scannerVersion,
        provenBy: "v2-incremental",
        lastFullAuditAt: prior.lastFullAuditAt,
        lastProofRefreshAt: nowMs,
        tags: orderedTags,
        frontierSuid: frontier,
      };
      await this.writeExtendedHealth(serviceId, state, lease, {
        status: "HEALTHY",
        cursorJson: JSON.stringify(cursor),
        lastFullScanAt: state.lastFullScanAt,
        lastProofRefreshAt: nowMs,
        error: null,
        resumeEligible: true,
        checkpointProvenance: "v2-incremental",
        expectedTagDomain: domain,
        expectedTagDomainValid: true,
        blockClass: null,
        invalidating: false,
        nowMs,
      });
      return { kind: "INCREMENTAL", partitions: snapshots, scannedObligations: scanned };
    } catch (error) {
      if (error instanceof CompletenessTickSkipped) throw error;
      return this.handleExtendedScanError(serviceId, snapshots, state, lease, error, nowMs);
    }
  }

  private async scanPhysicalFull(
    serviceId: string,
    nowMs: number,
    lease: CompletenessLease,
    state: ExtendedHealthState,
  ): Promise<GlobalCompletenessScanResult> {
    let snapshots: SourcePartitionSnapshot[];
    try {
      snapshots = (await this.snapshotPartitions(serviceId));
      this.assertFullStartAllowed(state, snapshots);
    } catch (error) {
      return this.handleExtendedScanError(serviceId, [], state, lease, error, nowMs);
    }
    return this.performPhysicalFull(serviceId, snapshots, nowMs, lease, state);
  }

  private async performPhysicalFull(
    serviceId: string,
    snapshots: readonly SourcePartitionSnapshot[],
    auditStartedAt: number,
    lease: CompletenessLease,
    state: ExtendedHealthState,
  ): Promise<GlobalCompletenessScanResult> {
    const completed: CompletenessCursorTag[] = [];
    let scanned = 0;
    let findings = 0;
    try {
      for (const snapshot of snapshots) {
        const walked = await this.walkPartition(
          serviceId,
          snapshot,
          undefined,
          auditStartedAt,
          lease,
          this.retainedTag(state, snapshot.tag),
        );
        completed.push(walked.cursorTag);
        scanned += walked.scannedObligations;
        findings += walked.findingCount;
      }
      const belowBoundChecked = true;
      // SDT-G174: await so finish-time ProofContradiction enters this catch → handleExtendedScanError.
      return await this.finishFullAudit(
        serviceId,
        snapshots,
        completed,
        scanned,
        findings,
        auditStartedAt,
        lease,
        state,
        auditStartedAt,
        belowBoundChecked,
      );
    } catch (error) {
      if (error instanceof CompletenessTickSkipped) throw error;
      return this.handleExtendedScanError(serviceId, snapshots, state, lease, error, auditStartedAt);
    }
  }

  private async startFullAudit(
    serviceId: string,
    snapshots: readonly SourcePartitionSnapshot[],
    nowMs: number,
    lease: CompletenessLease,
    state: ExtendedHealthState,
  ): Promise<GlobalCompletenessScanResult> {
    try {
      this.assertFullStartAllowed(state, snapshots);
      const ledger: FullAuditLedger = {
        scannerVersion: markedLedgerScannerVersion(this.scannerVersion),
        snapshots,
        expectedTagDomain: unionTags(state.expectedTagDomain, snapshots.map((snapshot) => snapshot.tag)),
        invalidationEpoch: state.invalidationEpoch,
        auditStartedAt: nowMs,
        nextPartitionIndex: 0,
        completedTags: [],
        scannedObligations: 0,
        findingCount: 0,
      };
      await this.writeLedger(serviceId, ledger, lease, nowMs);
      return this.continueFullAudit(serviceId, nowMs, lease, state, ledger);
    } catch (error) {
      if (error instanceof CompletenessTickSkipped) throw error;
      return this.handleExtendedScanError(serviceId, snapshots, state, lease, error, nowMs);
    }
  }

  private async restartExpiredLedger(
    serviceId: string,
    nowMs: number,
    lease: CompletenessLease,
    state: ExtendedHealthState,
  ): Promise<GlobalCompletenessScanResult> {
    await this.deleteLedger(serviceId);
    let snapshots: SourcePartitionSnapshot[];
    try {
      snapshots = (await this.snapshotPartitions(serviceId));
      this.assertFullStartAllowed(state, snapshots);
      const ledger: FullAuditLedger = {
        scannerVersion: markedLedgerScannerVersion(this.scannerVersion),
        snapshots,
        expectedTagDomain: unionTags(state.expectedTagDomain, snapshots.map((snapshot) => snapshot.tag)),
        invalidationEpoch: state.invalidationEpoch,
        auditStartedAt: nowMs,
        nextPartitionIndex: 0,
        completedTags: [],
        scannedObligations: 0,
        findingCount: 0,
      };
      await this.writeLedger(serviceId, ledger, lease, nowMs);
      await this.publishIncomplete(serviceId, state, lease, ledger, nowMs, "full_audit_expired");
      return {
        kind: "INCOMPLETE",
        partitions: snapshots,
        scannedObligations: 0,
        remainingPartitions: snapshots.length,
        reason: "full_audit_expired",
      };
    } catch (error) {
      if (error instanceof CompletenessTickSkipped) throw error;
      return this.handleExtendedScanError(serviceId, [], state, lease, error, nowMs);
    }
  }

  private async continueFullAudit(
    serviceId: string,
    nowMs: number,
    lease: CompletenessLease,
    state: ExtendedHealthState,
    ledger: FullAuditLedger,
  ): Promise<GlobalCompletenessScanResult> {
    if (nowMs - ledger.auditStartedAt > HARD_AUDIT_AGE_MS) {
      return this.restartExpiredLedger(serviceId, nowMs, lease, state);
    }
    const budget = this.positiveOption(this.options.fullAuditPartitionBudget, DEFAULT_FULL_AUDIT_PARTITION_BUDGET);
    let next = ledger.nextPartitionIndex;
    const completed = [...ledger.completedTags];
    let scanned = ledger.scannedObligations;
    let findings = ledger.findingCount;
    try {
      const stop = Math.min(ledger.snapshots.length, next + budget);
      while (next < stop) {
        const snapshot = ledger.snapshots[next];
        if (snapshot === undefined) throw new Error("full_audit_ledger_snapshot_missing");
        const walked = await this.walkPartition(
          serviceId,
          snapshot,
          undefined,
          nowMs,
          lease,
          this.retainedTag(state, snapshot.tag),
        );
        completed.push(walked.cursorTag);
        scanned += walked.scannedObligations;
        findings += walked.findingCount;
        next += 1;
        await this.writeLedger(serviceId, {
          ...ledger,
          nextPartitionIndex: next,
          completedTags: completed,
          scannedObligations: scanned,
          findingCount: findings,
        }, lease, nowMs);
      }
      if (next < ledger.snapshots.length) {
        const progress: FullAuditLedger = {
          ...ledger,
          nextPartitionIndex: next,
          completedTags: completed,
          scannedObligations: scanned,
          findingCount: findings,
        };
        await this.publishIncomplete(serviceId, state, lease, progress, nowMs, "full_audit_incomplete");
        return {
          kind: "INCOMPLETE",
          partitions: ledger.snapshots,
          scannedObligations: scanned,
          remainingPartitions: ledger.snapshots.length - next,
          reason: "full_audit_incomplete",
        };
      }
      const belowBoundChecked = ledger.scannerVersion === markedLedgerScannerVersion(this.scannerVersion);
      // SDT-G174: await so finish-time ProofContradiction enters this catch → handleExtendedScanError.
      return await this.finishFullAudit(
        serviceId,
        ledger.snapshots,
        completed,
        scanned,
        findings,
        ledger.auditStartedAt,
        lease,
        state,
        nowMs,
        belowBoundChecked,
      );
    } catch (error) {
      if (error instanceof CompletenessTickSkipped) throw error;
      return this.handleExtendedScanError(serviceId, ledger.snapshots, state, lease, error, nowMs);
    }
  }

  private async finishFullAudit(
    serviceId: string,
    snapshots: readonly SourcePartitionSnapshot[],
    completedTags: readonly CompletenessCursorTag[],
    scanned: number,
    findings: number,
    auditStartedAt: number,
    lease: CompletenessLease,
    state: ExtendedHealthState,
    nowMs: number,
    belowBoundChecked: boolean,
  ): Promise<GlobalCompletenessScanResult> {
    const end = await this.snapshotPartitions(serviceId);
    this.assertStartPartitionsRetained(snapshots, end);
    this.assertNondecreasingBounds(snapshots, end);
    if (!isSubset(state.expectedTagDomain, snapshots.map((snapshot) => snapshot.tag))) {
      throw new ProofContradiction("expected_tag_domain_missing_from_full_start");
    }
    if (findings > 0) {
      const retainedAuthority = retainedAuthorityCursor(this.scannerVersion, {
        resumeEligible: state.resumeEligible,
        checkpointProvenance: state.checkpointProvenance,
        healthScannerVersion: state.scannerVersion,
        expectedTagDomainValid: state.expectedTagDomainValid,
        cursorJson: state.cursorJson,
      });
      if (belowBoundChecked && retainedAuthority !== null) {
        const domain = unionTags(state.expectedTagDomain, snapshots.map((snapshot) => snapshot.tag));
        const priorByTag = new Map(retainedAuthority.tags.map((tag) => [tag.tag, tag]));
        // SDT-G175: atomic finish health + ledger consume; tag state best-effort after.
        await this.publishNonInvalidatingFinishAndConsumeLedger(serviceId, state, lease, {
          status: "BLOCK",
          cursorJson: state.cursorJson,
          lastFullScanAt: state.lastFullScanAt,
          lastProofRefreshAt: state.lastProofRefreshAt,
          error: "source present/global receipt absent in full-audit suffix",
          resumeEligible: true,
          checkpointProvenance: state.checkpointProvenance,
          expectedTagDomain: domain,
          expectedTagDomainValid: true,
          blockClass: "suffix",
          nowMs,
          completionAuditStartedAt: auditStartedAt,
        });
        await this.writeTagStatesBestEffort(
          serviceId,
          completedTags.map((tag) => priorByTag.get(tag.tag) ?? tag),
          nowMs,
          "suffix",
        );
        return { kind: "BLOCK", partitions: snapshots, findingCount: findings };
      }
      await this.publishInvalidHealth(
        serviceId,
        state,
        lease,
        "BLOCK",
        "source present/global receipt absent during full audit",
        nowMs,
        "contradiction",
      );
      return { kind: "BLOCK", partitions: snapshots, findingCount: findings };
    }
    const frontier = await this.settledFrontierAtSnapshot(serviceId, snapshots);
    const domain = unionTags(state.expectedTagDomain, snapshots.map((snapshot) => snapshot.tag));
    const cursor: CompletenessCursorV2 = {
      schema: CURSOR_V2_SCHEMA,
      serviceId,
      scannerVersion: this.scannerVersion,
      provenBy: "v2-full",
      lastFullAuditAt: auditStartedAt,
      lastProofRefreshAt: nowMs,
      tags: [...completedTags].sort((left, right) => left.tag.localeCompare(right.tag)),
      frontierSuid: frontier,
    };
    // SDT-G175: atomic finish health + ledger consume; tag state best-effort after.
    await this.publishNonInvalidatingFinishAndConsumeLedger(serviceId, state, lease, {
      status: "HEALTHY",
      cursorJson: JSON.stringify(cursor),
      lastFullScanAt: auditStartedAt,
      lastProofRefreshAt: nowMs,
      error: null,
      resumeEligible: true,
      checkpointProvenance: "v2-full",
      expectedTagDomain: domain,
      expectedTagDomainValid: true,
      blockClass: null,
      nowMs,
      completionAuditStartedAt: auditStartedAt,
    });
    await this.writeTagStatesBestEffort(serviceId, completedTags, nowMs, null);
    return { kind: "FULL", partitions: snapshots, scannedObligations: scanned };
  }

  private async publishIncomplete(
    serviceId: string,
    state: ExtendedHealthState,
    lease: CompletenessLease,
    ledger: FullAuditLedger,
    nowMs: number,
    reason: "full_audit_incomplete" | "full_audit_expired",
  ): Promise<void> {
    await this.writeExtendedHealth(serviceId, state, lease, {
      status: "STALE",
      cursorJson: state.cursorJson,
      lastFullScanAt: state.lastFullScanAt,
      lastProofRefreshAt: state.lastProofRefreshAt,
      error: reason,
      resumeEligible: state.resumeEligible,
      checkpointProvenance: state.checkpointProvenance,
      expectedTagDomain: ledger.expectedTagDomain,
      expectedTagDomainValid: state.expectedTagDomainValid,
      blockClass: state.blockClass,
      invalidating: false,
      nowMs,
    });
  }

  private async readLedger(serviceId: string): Promise<FullAuditLedger | null> {
    const row = await this.database.prepare(
      `SELECT * FROM serialized_dcb_completeness_full_audit_ledger WHERE service_id = ?`,
    ).bind(serviceId).first<D1Row>();
    if (row === null) return null;
    try {
      const snapshots = JSON.parse(asString(row.audit_start_snapshot, "ledger.audit_start_snapshot")) as unknown;
      const completedTags = JSON.parse(asString(row.completed_tags_json, "ledger.completed_tags_json")) as unknown;
      const domain = parseStringArray(row.expected_tag_domain);
      if (!Array.isArray(snapshots) || !Array.isArray(completedTags) || domain === null) throw new Error("ledger_shape_invalid");
      const parsedSnapshots = snapshots.map((raw): SourcePartitionSnapshot => {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("ledger_snapshot_invalid");
        const snapshot = raw as Record<string, unknown>;
        return {
          serviceId: asString(snapshot.serviceId, "ledger.snapshot.serviceId"),
          tag: asString(snapshot.tag, "ledger.snapshot.tag"),
          upperBoundSequence: asNumber(snapshot.upperBoundSequence, "ledger.snapshot.upperBoundSequence"),
        };
      });
      const parsedTags = completedTags.map((raw): CompletenessCursorTag => {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("ledger_tag_invalid");
        const tag = raw as Record<string, unknown>;
        const boundSequence = asNumber(tag.boundSequence, "ledger.tag.boundSequence");
        const boundEventId = asNullableString(tag.boundEventId, "ledger.tag.boundEventId");
        const boundDigest = asNullableString(tag.boundDigest, "ledger.tag.boundDigest");
        if ((boundSequence === 0) !== (boundEventId === null && boundDigest === null)) throw new Error("ledger_tag_bound_invalid");
        return { tag: asString(tag.tag, "ledger.tag.tag"), boundSequence, boundEventId, boundDigest };
      });
      return {
        scannerVersion: asString(row.scanner_version, "ledger.scanner_version"),
        snapshots: parsedSnapshots,
        expectedTagDomain: domain,
        invalidationEpoch: asNumber(row.invalidation_epoch, "ledger.invalidation_epoch"),
        auditStartedAt: asNumber(row.audit_started_at, "ledger.audit_started_at"),
        nextPartitionIndex: asNumber(row.next_partition_index, "ledger.next_partition_index"),
        completedTags: parsedTags,
        scannedObligations: asNumber(row.scanned_obligations, "ledger.scanned_obligations"),
        findingCount: asNumber(row.finding_count, "ledger.finding_count"),
      };
    } catch {
      await this.deleteLedger(serviceId);
      return null;
    }
  }

  private async writeLedger(
    serviceId: string,
    ledger: FullAuditLedger,
    lease: CompletenessLease,
    nowMs: number,
  ): Promise<void> {
    await this.renewLease(serviceId, lease);
    const written = await this.database.prepare(
      `INSERT INTO serialized_dcb_completeness_full_audit_ledger
         (service_id, scanner_version, audit_start_snapshot, expected_tag_domain, invalidation_epoch,
          audit_started_at, next_partition_index, completed_tags_json, scanned_obligations, finding_count, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM serialized_dcb_completeness_tick_lease WHERE ${OWNS_LEASE})
          AND COALESCE((SELECT invalidation_epoch FROM serialized_dcb_completeness_scanner_health WHERE service_id = ?), 0) = ?
       ON CONFLICT (service_id) DO UPDATE SET
         scanner_version = excluded.scanner_version,
         audit_start_snapshot = excluded.audit_start_snapshot,
         expected_tag_domain = excluded.expected_tag_domain,
         invalidation_epoch = excluded.invalidation_epoch,
         audit_started_at = excluded.audit_started_at,
         next_partition_index = excluded.next_partition_index,
         completed_tags_json = excluded.completed_tags_json,
         scanned_obligations = excluded.scanned_obligations,
         finding_count = excluded.finding_count,
         updated_at = excluded.updated_at
       RETURNING service_id`,
    ).bind(
      serviceId,
      ledger.scannerVersion,
      JSON.stringify(ledger.snapshots),
      JSON.stringify(ledger.expectedTagDomain),
      ledger.invalidationEpoch,
      ledger.auditStartedAt,
      ledger.nextPartitionIndex,
      JSON.stringify(ledger.completedTags),
      ledger.scannedObligations,
      ledger.findingCount,
      nowMs,
      serviceId,
      lease.token,
      lease.healthGeneration,
      serviceId,
      ledger.invalidationEpoch,
    ).first<{ service_id: string }>();
    if (written === null) throw new CompletenessTickSkipped("fence_rejected");
  }

  private async deleteLedger(serviceId: string): Promise<void> {
    await this.database.prepare(
      "DELETE FROM serialized_dcb_completeness_full_audit_ledger WHERE service_id = ?",
    ).bind(serviceId).run();
  }

  private positiveOption(value: number | undefined, fallback: number): number {
    return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
  }

  private assertFullStartAllowed(state: ExtendedHealthState, snapshots: readonly SourcePartitionSnapshot[]): void {
    if (!state.expectedTagDomainValid && state.lastFullScanAt !== null) throw new Error("expected_tag_domain_unreadable");
    const startTags = snapshots.map((snapshot) => snapshot.tag);
    if (!isSubset(state.expectedTagDomain, startTags)) {
      throw new ProofContradiction("expected_tag_domain_missing_from_full_start");
    }
    const startBounds = new Map(snapshots.map((snapshot) => [snapshot.tag, snapshot.upperBoundSequence]));
    const v2 = cursorV2FromJson(state.cursorJson);
    const prior = v2?.tags.map((tag) => ({ tag: tag.tag, bound: tag.boundSequence })) ??
      settledCursorV1FromJson(state.cursorJson)?.snapshots.map((snapshot) => ({ tag: snapshot.tag, bound: snapshot.upperBoundSequence })) ?? [];
    if (prior.some((tag) => (startBounds.get(tag.tag) ?? -1) < tag.bound)) {
      throw new ProofContradiction("source_partition_bound_regressed");
    }
  }

  private async handleExtendedScanError(
    serviceId: string,
    snapshots: readonly SourcePartitionSnapshot[],
    state: ExtendedHealthState,
    lease: CompletenessLease,
    error: unknown,
    nowMs: number,
  ): Promise<GlobalCompletenessScanResult> {
    const message = errorText(error);
    if (error instanceof ProofContradiction) {
      await this.publishInvalidHealth(serviceId, state, lease, "BLOCK", message, nowMs, "contradiction");
      return { kind: "BLOCK", partitions: snapshots, findingCount: 1 };
    }
    const status: "UNKNOWN" | "FAILED" = message.startsWith("source_") || message.includes("expected_tag_domain")
      ? "UNKNOWN"
      : "FAILED";
    if (status === "FAILED") {
      await this.appendFinding(serviceId, {
        identity: scannerFailureIdentity(serviceId),
        type: "GLOBAL_ARRAY_SCANNER_FAILURE",
        partitionTag: null,
        obligationSequence: null,
        eventId: null,
        eventDigest: null,
      }, nowMs).catch(() => undefined);
    }
    await this.publishInvalidHealth(serviceId, state, lease, status, message, nowMs, status === "UNKNOWN" ? "source" : "unknown");
    return status === "UNKNOWN" ? { kind: "UNKNOWN", reason: message } : { kind: "FAILED", error: message };
  }

  private async publishInvalidHealth(
    serviceId: string,
    state: ExtendedHealthState,
    lease: CompletenessLease,
    status: "FAILED" | "UNKNOWN" | "BLOCK",
    message: string,
    nowMs: number,
    blockClass: "contradiction" | "source" | "malformed" | "unknown",
  ): Promise<void> {
    await this.writeExtendedHealth(serviceId, state, lease, {
      status,
      cursorJson: null,
      lastFullScanAt: state.lastFullScanAt,
      lastProofRefreshAt: state.lastProofRefreshAt,
      error: message,
      resumeEligible: false,
      checkpointProvenance: null,
      expectedTagDomain: state.expectedTagDomain,
      expectedTagDomainValid: state.expectedTagDomainValid,
      blockClass,
      invalidating: true,
      nowMs,
    });
  }

  private async writeExtendedHealth(
    serviceId: string,
    state: ExtendedHealthState,
    lease: CompletenessLease,
    input: Readonly<{
      status: GlobalCompletenessHealth;
      cursorJson: string | null;
      lastFullScanAt: number | null;
      lastProofRefreshAt: number | null;
      error: string | null;
      resumeEligible: boolean;
      checkpointProvenance: "v2-full" | "v2-incremental" | null;
      expectedTagDomain: readonly string[];
      expectedTagDomainValid: boolean;
      blockClass: ExtendedHealthState["blockClass"];
      invalidating: boolean;
      nowMs: number;
      completionAuditStartedAt?: number;
    }>,
  ): Promise<void> {
    const nextEpoch = state.invalidationEpoch + (input.invalidating ? 1 : 0);
    const completionStart = input.completionAuditStartedAt ?? null;
    try {
      const published = await this.database.prepare(
        `INSERT INTO serialized_dcb_completeness_scanner_health
           (service_id, scanner_version, status, cursor_json, last_full_scan_at, last_error, updated_at,
            resume_eligible, checkpoint_provenance, last_proof_refresh_at, expected_tag_domain,
            expected_tag_domain_valid, block_class, invalidation_epoch)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM serialized_dcb_completeness_tick_lease WHERE ${OWNS_LEASE})
            AND COALESCE((SELECT invalidation_epoch FROM serialized_dcb_completeness_scanner_health WHERE service_id = ?), 0) = ?
            AND (
              ? IS NULL
              OR (
                ? - ? <= ?
                AND ? >= COALESCE(
                  (SELECT last_full_scan_at FROM serialized_dcb_completeness_scanner_health WHERE service_id = ?),
                  ?
                )
              )
            )
         ON CONFLICT (service_id) DO UPDATE SET
           scanner_version = excluded.scanner_version,
           status = excluded.status,
           cursor_json = excluded.cursor_json,
           last_full_scan_at = CASE
             WHEN excluded.last_full_scan_at IS NULL THEN serialized_dcb_completeness_scanner_health.last_full_scan_at
             ELSE excluded.last_full_scan_at
           END,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at,
           resume_eligible = excluded.resume_eligible,
           checkpoint_provenance = excluded.checkpoint_provenance,
           last_proof_refresh_at = excluded.last_proof_refresh_at,
           expected_tag_domain = excluded.expected_tag_domain,
           expected_tag_domain_valid = excluded.expected_tag_domain_valid,
           block_class = excluded.block_class,
           invalidation_epoch = excluded.invalidation_epoch
         RETURNING service_id`,
      ).bind(
        serviceId,
        this.scannerVersion,
        input.status,
        input.cursorJson,
        input.lastFullScanAt,
        input.error,
        input.nowMs,
        input.resumeEligible ? 1 : 0,
        input.checkpointProvenance,
        input.lastProofRefreshAt,
        JSON.stringify(input.expectedTagDomain),
        input.expectedTagDomainValid ? 1 : 0,
        input.blockClass,
        nextEpoch,
        serviceId,
        lease.token,
        lease.healthGeneration,
        serviceId,
        state.invalidationEpoch,
        completionStart,
        input.nowMs,
        completionStart,
        HARD_AUDIT_AGE_MS,
        completionStart,
        serviceId,
        completionStart,
      ).first<{ service_id: string }>();
      if (published === null) throw new CompletenessTickSkipped("fence_rejected");
      if (input.invalidating) await this.deleteLedger(serviceId);
    } catch (error) {
      if (error instanceof CompletenessTickSkipped) throw error;
      throw new CompletenessTickSkipped("publication_failed");
    }
  }

  /**
   * SDT-G175: non-invalidating finish publish + ledger DELETE in one D1 batch.
   * DELETE is guarded on the landed health row (not post-write OWNS_LEASE —
   * migration 0023 bumps health_generation on non-STALE health writes).
   */
  private async publishNonInvalidatingFinishAndConsumeLedger(
    serviceId: string,
    state: ExtendedHealthState,
    lease: CompletenessLease,
    input: Readonly<{
      status: GlobalCompletenessHealth;
      cursorJson: string | null;
      lastFullScanAt: number | null;
      lastProofRefreshAt: number | null;
      error: string | null;
      resumeEligible: boolean;
      checkpointProvenance: "v2-full" | "v2-incremental" | null;
      expectedTagDomain: readonly string[];
      expectedTagDomainValid: boolean;
      blockClass: ExtendedHealthState["blockClass"];
      nowMs: number;
      completionAuditStartedAt?: number;
    }>,
  ): Promise<void> {
    const nextEpoch = state.invalidationEpoch;
    const completionStart = input.completionAuditStartedAt ?? null;
    try {
      const health = this.database.prepare(
        `INSERT INTO serialized_dcb_completeness_scanner_health
           (service_id, scanner_version, status, cursor_json, last_full_scan_at, last_error, updated_at,
            resume_eligible, checkpoint_provenance, last_proof_refresh_at, expected_tag_domain,
            expected_tag_domain_valid, block_class, invalidation_epoch)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM serialized_dcb_completeness_tick_lease WHERE ${OWNS_LEASE})
            AND COALESCE((SELECT invalidation_epoch FROM serialized_dcb_completeness_scanner_health WHERE service_id = ?), 0) = ?
            AND (
              ? IS NULL
              OR (
                ? - ? <= ?
                AND ? >= COALESCE(
                  (SELECT last_full_scan_at FROM serialized_dcb_completeness_scanner_health WHERE service_id = ?),
                  ?
                )
              )
            )
         ON CONFLICT (service_id) DO UPDATE SET
           scanner_version = excluded.scanner_version,
           status = excluded.status,
           cursor_json = excluded.cursor_json,
           last_full_scan_at = CASE
             WHEN excluded.last_full_scan_at IS NULL THEN serialized_dcb_completeness_scanner_health.last_full_scan_at
             ELSE excluded.last_full_scan_at
           END,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at,
           resume_eligible = excluded.resume_eligible,
           checkpoint_provenance = excluded.checkpoint_provenance,
           last_proof_refresh_at = excluded.last_proof_refresh_at,
           expected_tag_domain = excluded.expected_tag_domain,
           expected_tag_domain_valid = excluded.expected_tag_domain_valid,
           block_class = excluded.block_class,
           invalidation_epoch = excluded.invalidation_epoch
         RETURNING service_id`,
      ).bind(
        serviceId,
        this.scannerVersion,
        input.status,
        input.cursorJson,
        input.lastFullScanAt,
        input.error,
        input.nowMs,
        input.resumeEligible ? 1 : 0,
        input.checkpointProvenance,
        input.lastProofRefreshAt,
        JSON.stringify(input.expectedTagDomain),
        input.expectedTagDomainValid ? 1 : 0,
        input.blockClass,
        nextEpoch,
        serviceId,
        lease.token,
        lease.healthGeneration,
        serviceId,
        state.invalidationEpoch,
        completionStart,
        input.nowMs,
        completionStart,
        HARD_AUDIT_AGE_MS,
        completionStart,
        serviceId,
        completionStart,
      );
      // Guard DELETE on the row just written: updated_at + status + epoch + null-safe block_class.
      const consume = this.database.prepare(
        `DELETE FROM serialized_dcb_completeness_full_audit_ledger
          WHERE service_id = ?
            AND EXISTS (
              SELECT 1 FROM serialized_dcb_completeness_scanner_health
               WHERE service_id = ?
                 AND updated_at = ?
                 AND status = ?
                 AND invalidation_epoch = ?
                 AND (
                   (? IS NULL AND block_class IS NULL)
                   OR block_class = ?
                 )
            )`,
      ).bind(
        serviceId,
        serviceId,
        input.nowMs,
        input.status,
        nextEpoch,
        input.blockClass,
        input.blockClass,
      );
      const batch = await this.database.batch([health, consume]);
      const returned = batch[0]?.results ?? [];
      if (returned.length === 0) throw new CompletenessTickSkipped("fence_rejected");
    } catch (error) {
      if (error instanceof CompletenessTickSkipped) throw error;
      throw new CompletenessTickSkipped("publication_failed");
    }
  }

  private async walkPartition(
    serviceId: string,
    snapshot: SourcePartitionSnapshot,
    previous: CompletenessCursorTag | undefined,
    nowMs: number,
    lease: CompletenessLease,
    retainedBound?: CompletenessCursorTag,
  ): Promise<PartitionWalk> {
    const source = this.tags.get(scopeIdFor(this.tags, {
      serviceId: snapshot.serviceId,
      doClass: "tag",
      identity: snapshot.tag,
    })) as unknown as TagSourceStub;
    // Full audit leaves `previous` unset so the walk still starts at sequence 0.
    // `retainedBound` is a separate comparison against the proven cursor.
    const priorBound = previous?.boundSequence ?? 0;
    let afterSequence = priorBound > 0 ? priorBound - 1 : 0;
    let finished = false;
    let scanned = 0;
    let findings = 0;
    let suffixFindings = 0;
    let lastFact: SourceObligationFact | null = null;
    try {
      while (!finished) {
        await this.renewLease(serviceId, lease);
        const page = await this.readSourcePage(source, {
          serviceId: snapshot.serviceId,
          tag: snapshot.tag,
          upperBoundSequence: snapshot.upperBoundSequence,
          afterSequence,
          limit: PAGE_SIZE,
        });
        this.assertPage(snapshot, afterSequence, page);
        for (const obligation of page.rows) {
          if (obligation.obligationSequence !== afterSequence + 1 || obligation.obligationSequence > snapshot.upperBoundSequence) {
            throw new Error(`source_page_sequence_outside_snapshot:${snapshot.tag}`);
          }
          afterSequence = obligation.obligationSequence;
          lastFact = obligation;
          if (previous !== undefined && obligation.obligationSequence === previous.boundSequence &&
            (obligation.eventId !== previous.boundEventId || obligation.eventDigest !== previous.boundDigest)) {
            throw new ProofContradiction(`source_bound_contact_mismatch:${snapshot.tag}`);
          }
          if (retainedBound !== undefined && obligation.obligationSequence === retainedBound.boundSequence &&
            (obligation.eventId !== retainedBound.boundEventId || obligation.eventDigest !== retainedBound.boundDigest)) {
            throw new ProofContradiction(`source_bound_contact_mismatch:${snapshot.tag}`);
          }
          let joined: boolean;
          try {
            joined = this.options.globalReceiptMatcher === undefined
              ? await this.globalReceiptMatches(snapshot.serviceId, snapshot.tag, obligation)
              : await this.options.globalReceiptMatcher(snapshot.serviceId, snapshot.tag, obligation);
          } catch (error) {
            await this.appendFinding(snapshot.serviceId, {
              identity: `GLOBAL_RECEIPT_UNAVAILABLE|${snapshot.serviceId}|${snapshot.tag}|${obligation.obligationSequence}|${obligation.eventId}|${obligation.eventDigest}`,
              type: "GLOBAL_ARRAY_RECEIPT_UNAVAILABLE",
              partitionTag: snapshot.tag,
              obligationSequence: obligation.obligationSequence,
              eventId: obligation.eventId,
              eventDigest: obligation.eventDigest,
            }, nowMs).catch(() => undefined);
            throw error;
          }
          if (obligation.obligationSequence > priorBound) scanned += 1;
          if (!joined) {
            await this.appendObligationFinding(snapshot.serviceId, snapshot.tag, obligation, nowMs);
            findings += 1;
            const belowRetained = retainedBound !== undefined &&
              obligation.obligationSequence <= retainedBound.boundSequence;
            if (obligation.obligationSequence > priorBound) suffixFindings += 1;
            if (obligation.obligationSequence <= priorBound || belowRetained) {
              throw new ProofContradiction(`global_proof_missing_below_bound:${snapshot.tag}:${obligation.obligationSequence}`);
            }
          }
        }
        if (!page.hasMore) finished = true;
        else if (page.rows.length === 0) throw new Error(`source_page_truncated:${snapshot.tag}`);
      }
      if (snapshot.upperBoundSequence > 0 && afterSequence === 0) throw new Error(`source_partition_missing_rows:${snapshot.tag}`);
      if (afterSequence !== snapshot.upperBoundSequence) throw new Error(`source_partition_range_incomplete:${snapshot.tag}`);
      if (snapshot.upperBoundSequence > 0 && (lastFact === null || lastFact.obligationSequence !== snapshot.upperBoundSequence)) {
        throw new Error(`source_partition_bound_missing:${snapshot.tag}`);
      }
      return {
        cursorTag: {
          tag: snapshot.tag,
          boundSequence: snapshot.upperBoundSequence,
          boundEventId: lastFact?.eventId ?? null,
          boundDigest: lastFact?.eventDigest ?? null,
        },
        scannedObligations: scanned,
        findingCount: findings,
        suffixFindingCount: suffixFindings,
      };
    } catch (error) {
      if (errorText(error).startsWith("source_")) {
        await this.appendFinding(snapshot.serviceId, {
          identity: sourceUnavailableIdentity(snapshot.serviceId, snapshot.tag),
          type: "GLOBAL_ARRAY_SOURCE_PARTITION_UNAVAILABLE",
          partitionTag: snapshot.tag,
          obligationSequence: null,
          eventId: null,
          eventDigest: null,
        }, nowMs).catch(() => undefined);
      }
      throw error;
    }
  }

  private async readSourcePage(
    source: TagSourceStub,
    input: Readonly<{
      serviceId: string;
      tag: string;
      upperBoundSequence: number;
      afterSequence: number;
      limit: number;
    }>,
  ): Promise<SourceObligationPage> {
    const url = new URL("https://g44-source.internal/__internal/g44/source-obligations");
    url.searchParams.set("__serviceId", input.serviceId);
    url.searchParams.set("__tag", input.tag);
    const response = await source.fetch(new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-sdt-g44-source-scan": "1" },
      body: JSON.stringify(input),
    }));
    if (!response.ok) throw new Error(`source_partition_unreadable:${response.status}`);
    return sourcePageFrom(await response.json<unknown>());
  }

  private async writeTagState(
    serviceId: string,
    tag: CompletenessCursorTag,
    nowMs: number,
    blockClass: "suffix" | null,
  ): Promise<void> {
    await this.database.prepare(
      `INSERT INTO serialized_dcb_completeness_tag_state
         (service_id, partition_tag, bound_sequence, bound_event_id, bound_event_digest, last_contact_at, block_class)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (service_id, partition_tag) DO UPDATE SET
         bound_sequence = MAX(serialized_dcb_completeness_tag_state.bound_sequence, excluded.bound_sequence),
         bound_event_id = CASE WHEN excluded.bound_sequence >= serialized_dcb_completeness_tag_state.bound_sequence THEN excluded.bound_event_id ELSE serialized_dcb_completeness_tag_state.bound_event_id END,
         bound_event_digest = CASE WHEN excluded.bound_sequence >= serialized_dcb_completeness_tag_state.bound_sequence THEN excluded.bound_event_digest ELSE serialized_dcb_completeness_tag_state.bound_event_digest END,
         last_contact_at = MAX(serialized_dcb_completeness_tag_state.last_contact_at, excluded.last_contact_at),
         block_class = excluded.block_class`,
    ).bind(serviceId, tag.tag, tag.boundSequence, tag.boundEventId, tag.boundDigest, nowMs, blockClass).run();
  }

  /** SDT-G175: after successful finish publish, tag-state writes must not invalidate health. */
  private async writeTagStatesBestEffort(
    serviceId: string,
    tags: readonly CompletenessCursorTag[],
    nowMs: number,
    blockClass: "suffix" | null,
  ): Promise<void> {
    for (const tag of tags) {
      try {
        await this.writeTagState(serviceId, tag, nowMs, blockClass);
      } catch {
        // Best-effort only; never escalate to handleExtendedScanError.
      }
    }
  }

  private async advancedFrontier(
    serviceId: string,
    prior: string | null,
    contacts: readonly SourcePartitionSnapshot[],
  ): Promise<string | null> {
    let frontier = prior;
    for (const snapshot of contacts) {
      const candidate = await this.partitionFrontier(serviceId, snapshot);
      if (candidate !== null && (frontier === null || candidate > frontier)) frontier = candidate;
    }
    return frontier;
  }

  private async partitionFrontier(serviceId: string, snapshot: SourcePartitionSnapshot): Promise<string | null> {
    const row = await this.database.prepare(
      `SELECT MAX(event."SortableUniqueId" COLLATE BINARY) AS frontier_suid
         FROM serialized_dcb_global_receipts receipt
         JOIN dcb_events event ON event."ServiceId" = receipt.service_id AND event."Id" = receipt.event_id
        WHERE receipt.service_id = ? AND receipt.partition_tag = ? AND receipt.obligation_sequence <= ?`,
    ).bind(serviceId, snapshot.tag, snapshot.upperBoundSequence).first<D1Row>();
    return typeof row?.frontier_suid === "string" && row.frontier_suid.length > 0 ? row.frontier_suid : null;
  }

  private async settledFrontierAtSnapshot(
    serviceId: string,
    snapshots: readonly SourcePartitionSnapshot[],
  ): Promise<string | null> {
    let frontier: string | null = null;
    for (const snapshot of snapshots) {
      const candidate = await this.partitionFrontier(serviceId, snapshot);
      if (candidate !== null && (frontier === null || candidate > frontier)) frontier = candidate;
    }
    return frontier;
  }

  private async scanLegacyFull(
    serviceId: string,
    nowMs: number,
    lease: CompletenessLease,
  ): Promise<GlobalCompletenessScanResult> {
    let snapshots: SourcePartitionSnapshot[];
    try {
      snapshots = await this.snapshotPartitions(serviceId);
    } catch (error) {
      const message = errorText(error);
      await this.appendFinding(serviceId, {
        identity: scannerFailureIdentity(serviceId),
        type: "GLOBAL_ARRAY_SCANNER_FAILURE",
        partitionTag: null,
        obligationSequence: null,
        eventId: null,
        eventDigest: null,
      }, nowMs).catch(() => undefined);
      await this.writeLegacyHealth(serviceId, "FAILED", null, null, message, nowMs, lease);
      return { kind: "FAILED", error: message };
    }
    let scanned = 0;
    let findings = 0;
    try {
      for (const snapshot of snapshots) {
        const walked = await this.walkPartition(serviceId, snapshot, undefined, nowMs, lease);
        scanned += walked.scannedObligations;
        findings += walked.findingCount;
      }
      const endSnapshots = await this.snapshotPartitions(serviceId);
      this.assertStartPartitionsRetained(snapshots, endSnapshots);
      if (findings > 0) {
        this.assertSnapshotUniverseUnchanged(snapshots, endSnapshots);
        await this.writeLegacyHealth(serviceId, "BLOCK", null, null, "source present/global receipt absent", nowMs, lease);
        return { kind: "BLOCK", partitions: snapshots, findingCount: findings };
      }
      const cursor: SettledCursorV1 = {
        schema: "sdt-g58-settled-frontier/v1",
        snapshots,
        frontierSuid: await this.settledFrontierAtSnapshot(serviceId, snapshots),
      };
      await this.writeLegacyHealth(serviceId, "HEALTHY", JSON.stringify(cursor), nowMs, null, nowMs, lease);
      return { kind: "FULL", partitions: snapshots, scannedObligations: scanned };
    } catch (error) {
      if (error instanceof CompletenessTickSkipped) throw error;
      const message = errorText(error);
      const status: GlobalCompletenessHealth = message.startsWith("source_") ? "UNKNOWN" : "FAILED";
      if (status === "FAILED") {
        await this.appendFinding(serviceId, {
          identity: scannerFailureIdentity(serviceId),
          type: "GLOBAL_ARRAY_SCANNER_FAILURE",
          partitionTag: null,
          obligationSequence: null,
          eventId: null,
          eventDigest: null,
        }, nowMs).catch(() => undefined);
      }
      await this.writeLegacyHealth(serviceId, status, null, null, message, nowMs, lease);
      return status === "UNKNOWN" ? { kind: "UNKNOWN", reason: message } : { kind: "FAILED", error: message };
    }
  }

  private async writeLegacyHealth(
    serviceId: string,
    status: GlobalCompletenessHealth,
    cursor: string | null,
    lastFullScanAt: number | null,
    error: string | null,
    nowMs: number,
    lease?: CompletenessLease,
  ): Promise<void> {
    const fence = lease === undefined ? "1" : `EXISTS (SELECT 1 FROM serialized_dcb_completeness_tick_lease WHERE ${OWNS_LEASE})`;
    const values = [serviceId, this.scannerVersion, status, cursor, lastFullScanAt, error, nowMs];
    try {
      const published = await this.database.prepare(
        `INSERT INTO serialized_dcb_completeness_scanner_health
           (service_id, scanner_version, status, cursor_json, last_full_scan_at, last_error, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${fence}
         ON CONFLICT (service_id) DO UPDATE SET scanner_version = excluded.scanner_version,
           status = excluded.status,
           cursor_json = COALESCE(excluded.cursor_json, serialized_dcb_completeness_scanner_health.cursor_json),
           last_full_scan_at = COALESCE(excluded.last_full_scan_at, serialized_dcb_completeness_scanner_health.last_full_scan_at),
           last_error = excluded.last_error, updated_at = excluded.updated_at
         RETURNING service_id`,
      ).bind(...values, ...(lease === undefined ? [] : [serviceId, lease.token, lease.healthGeneration]))
        .first<{ service_id: string }>();
      if (lease !== undefined && published === null) throw new CompletenessTickSkipped("fence_rejected");
    } catch (error) {
      if (lease === undefined || error instanceof CompletenessTickSkipped) throw error;
      throw new CompletenessTickSkipped("publication_failed");
    }
  }

  /** Read health from the proof-refresh clock; hard audit age always wins. */
  async readHealth(
    serviceId: string,
    nowMs: number,
    staleAfterMs = G44_HEALTH_STALE_AFTER_MS,
  ): Promise<GlobalCompletenessHealthRecord> {
    if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(staleAfterMs) || staleAfterMs < 1) {
      throw new Error("g44_health_read_invalid_time");
    }
    const incremental = await this.hasIncrementalSchema();
    const row = await this.database.prepare(incremental
      ? `SELECT service_id, scanner_version, status, cursor_json, last_full_scan_at,
                last_proof_refresh_at, last_error, updated_at
           FROM serialized_dcb_completeness_scanner_health WHERE service_id = ?`
      : `SELECT service_id, scanner_version, status, cursor_json, last_full_scan_at,
                last_full_scan_at AS last_proof_refresh_at, last_error, updated_at
           FROM serialized_dcb_completeness_scanner_health WHERE service_id = ?`)
      .bind(serviceId).first<D1Row>();
    if (row === null) {
      return {
        serviceId,
        scannerVersion: this.scannerVersion,
        status: "UNKNOWN",
        cursorJson: null,
        lastSettledFrontierSuid: null,
        lastFullScanAt: null,
        lastProofRefreshAt: null,
        lastError: "scanner_has_never_run",
        updatedAt: nowMs,
      };
    }
    const status = asString(row.status, "scanner_health.status") as GlobalCompletenessHealth;
    const cursorJson = asNullableString(row.cursor_json, "scanner_health.cursor_json");
    const lastFullScanAt = asNullableNumber(row.last_full_scan_at, "scanner_health.last_full_scan_at");
    const lastProofRefreshAt = asNullableNumber(row.last_proof_refresh_at, "scanner_health.last_proof_refresh_at");
    let effectiveStatus = status;
    let error = asNullableString(row.last_error, "scanner_health.last_error");
    if (status === "HEALTHY" && lastFullScanAt !== null && nowMs - lastFullScanAt > HARD_AUDIT_AGE_MS) {
      effectiveStatus = "STALE";
      error = "audit_overdue";
      await this.conditionallyMarkStale(serviceId, nowMs, lastProofRefreshAt, lastFullScanAt, "audit_overdue", incremental);
    } else if (status === "HEALTHY" && (lastProofRefreshAt === null || nowMs - lastProofRefreshAt > staleAfterMs)) {
      effectiveStatus = "STALE";
      error = incremental ? "scanner_proof_refresh_stale" : "scanner_full_scan_stale";
      await this.conditionallyMarkStale(serviceId, nowMs, lastProofRefreshAt, lastFullScanAt, error, incremental);
    }
    if (!["HEALTHY", "UNKNOWN", "FAILED", "STALE", "BLOCK", "UNSETTLED"].includes(effectiveStatus)) {
      throw new Error("scanner_health_status_invalid");
    }
    return {
      serviceId: asString(row.service_id, "scanner_health.service_id"),
      scannerVersion: asString(row.scanner_version, "scanner_health.scanner_version"),
      status: effectiveStatus,
      cursorJson,
      lastSettledFrontierSuid: settledFrontierFromCursor(cursorJson),
      lastFullScanAt,
      lastProofRefreshAt,
      lastError: error,
      updatedAt: effectiveStatus === status ? asNumber(row.updated_at, "scanner_health.updated_at") : nowMs,
    };
  }

  private async conditionallyMarkStale(
    serviceId: string,
    nowMs: number,
    lastProofRefreshAt: number | null,
    lastFullScanAt: number | null,
    reason: string,
    incremental: boolean,
  ): Promise<void> {
    await this.database.prepare(incremental
      ? `UPDATE serialized_dcb_completeness_scanner_health
            SET status = 'STALE', last_error = ?, updated_at = ?
          WHERE service_id = ? AND status = 'HEALTHY'
            AND last_proof_refresh_at IS ? AND last_full_scan_at IS ?`
      : `UPDATE serialized_dcb_completeness_scanner_health
            SET status = 'STALE', last_error = ?, updated_at = ?
          WHERE service_id = ? AND status = 'HEALTHY' AND last_full_scan_at IS ?`)
      .bind(...(incremental
        ? [reason, nowMs, serviceId, lastProofRefreshAt, lastFullScanAt]
        : [reason, nowMs, serviceId, lastFullScanAt]))
      .run();
  }

  async coverage(serviceId: string, nowMs: number): Promise<GlobalCompletenessCoverage> {
    const health = await this.readHealth(serviceId, nowMs);
    if (health.status === "HEALTHY") {
      return {
        kind: "SETTLED",
        health,
        frontierSuid: health.lastSettledFrontierSuid,
        reason: null,
        partitionTag: null,
        observedAt: health.updatedAt,
      };
    }
    return {
      kind: "BLOCK/UNSETTLED",
      health,
      frontierSuid: health.lastSettledFrontierSuid,
      reason: health.lastError ?? `scanner_${health.status.toLowerCase()}`,
      partitionTag: await this.latestFindingPartitionTag(serviceId),
      observedAt: health.updatedAt,
    };
  }

  async coverageForObligation(
    serviceId: string,
    tag: string,
    obligationSequence: number,
    nowMs: number,
  ): Promise<GlobalCompletenessCoverage> {
    if (serviceId.length === 0 || tag.length === 0 || !Number.isSafeInteger(obligationSequence) || obligationSequence < 1) {
      throw new Error("g44_coverage_obligation_invalid_identity");
    }
    const incomplete = await this.coverageDuringIncompleteAudit(serviceId, tag, obligationSequence, nowMs);
    if (incomplete !== null) return incomplete;
    const decision = await this.coverage(serviceId, nowMs);
    if (decision.kind !== "SETTLED" || cursorIncludesObligation(decision.health.cursorJson, serviceId, tag, obligationSequence)) {
      return decision;
    }
    return {
      kind: "BLOCK/UNSETTLED",
      health: decision.health,
      frontierSuid: decision.frontierSuid,
      reason: `obligation_not_in_settled_cursor:${tag}:${obligationSequence}`,
      partitionTag: tag,
      observedAt: decision.observedAt,
    };
  }

  /**
   * One SELECT of health plus the in-flight ledger. Returns null when the
   * incomplete-audit shortcut does not apply, so callers keep the service-wide
   * coverage decision.
   */
  private async coverageDuringIncompleteAudit(
    serviceId: string,
    tag: string,
    obligationSequence: number,
    nowMs: number,
  ): Promise<GlobalCompletenessCoverage | null> {
    if (!Number.isSafeInteger(nowMs) || !(await this.hasIncrementalSchema())) return null;
    const row = await this.database.prepare(
      `SELECT health.service_id, health.scanner_version, health.status, health.cursor_json,
              health.last_full_scan_at, health.last_proof_refresh_at, health.last_error, health.updated_at,
              health.resume_eligible, health.checkpoint_provenance, health.expected_tag_domain,
              health.expected_tag_domain_valid, health.invalidation_epoch,
              ledger.scanner_version AS ledger_scanner_version,
              ledger.invalidation_epoch AS ledger_invalidation_epoch
         FROM serialized_dcb_completeness_scanner_health AS health
         LEFT JOIN serialized_dcb_completeness_full_audit_ledger AS ledger
           ON ledger.service_id = health.service_id
        WHERE health.service_id = ?`,
    ).bind(serviceId).first<D1Row>();
    if (row === null) return null;
    const status = asString(row.status, "scanner_health.status");
    const lastError = asNullableString(row.last_error, "scanner_health.last_error");
    const lastFullScanAt = asNullableNumber(row.last_full_scan_at, "scanner_health.last_full_scan_at");
    const updatedAt = asNumber(row.updated_at, "scanner_health.updated_at");
    const cursorJson = asNullableString(row.cursor_json, "scanner_health.cursor_json");
    const domain = parseStringArray(row.expected_tag_domain);
    const ledgerVersion = asNullableString(row.ledger_scanner_version, "ledger.scanner_version");
    const ledgerEpoch = asNullableNumber(row.ledger_invalidation_epoch, "ledger.invalidation_epoch");
    const healthEpoch = asNumber(row.invalidation_epoch, "scanner_health.invalidation_epoch");
    const authority = retainedAuthorityCursor(this.scannerVersion, {
      resumeEligible: row.resume_eligible === 1,
      checkpointProvenance: typeof row.checkpoint_provenance === "string" ? row.checkpoint_provenance : null,
      healthScannerVersion: asString(row.scanner_version, "scanner_health.scanner_version"),
      expectedTagDomainValid: row.expected_tag_domain_valid === 1 && domain !== null,
      cursorJson,
    });
    const marked = ledgerVersion === markedLedgerScannerVersion(this.scannerVersion) && ledgerEpoch === healthEpoch;
    const fresh = lastFullScanAt !== null && nowMs - lastFullScanAt <= HARD_AUDIT_AGE_MS &&
      nowMs - updatedAt <= G44_HEALTH_STALE_AFTER_MS;
    if (status !== "STALE" || lastError !== "full_audit_incomplete" || authority === null || !marked || !fresh) {
      return null;
    }
    const health: GlobalCompletenessHealthRecord = {
      serviceId: asString(row.service_id, "scanner_health.service_id"),
      scannerVersion: asString(row.scanner_version, "scanner_health.scanner_version"),
      status: "STALE",
      cursorJson,
      lastSettledFrontierSuid: settledFrontierFromCursor(cursorJson),
      lastFullScanAt,
      lastProofRefreshAt: asNullableNumber(row.last_proof_refresh_at, "scanner_health.last_proof_refresh_at"),
      lastError,
      updatedAt,
    };
    if (!cursorIncludesObligation(cursorJson, serviceId, tag, obligationSequence)) {
      return {
        kind: "BLOCK/UNSETTLED",
        health,
        frontierSuid: health.lastSettledFrontierSuid,
        reason: `obligation_not_in_settled_cursor:${tag}:${obligationSequence}`,
        partitionTag: tag,
        observedAt: updatedAt,
      };
    }
    return {
      kind: "SETTLED",
      health,
      frontierSuid: health.lastSettledFrontierSuid,
      reason: null,
      partitionTag: null,
      observedAt: updatedAt,
    };
  }

  async recordDetectorFailure(serviceId: string, error: unknown, nowMs: number): Promise<void> {
    const message = `detector_failure:${errorText(error).slice(0, 256)}`;
    await this.appendFinding(serviceId, {
      identity: `GLOBAL_DETECTOR_FAILURE|${serviceId}`,
      type: "GLOBAL_ARRAY_DETECTOR_FAILURE",
      partitionTag: null,
      obligationSequence: null,
      eventId: null,
      eventDigest: null,
    }, nowMs);
    if (!(await this.hasIncrementalSchema())) {
      await this.writeLegacyHealth(serviceId, "FAILED", null, null, message, nowMs);
      return;
    }
    await this.database.prepare(
      `INSERT INTO serialized_dcb_completeness_scanner_health
         (service_id, scanner_version, status, cursor_json, last_full_scan_at, last_error, updated_at,
          resume_eligible, checkpoint_provenance, last_proof_refresh_at, expected_tag_domain,
          expected_tag_domain_valid, block_class, invalidation_epoch)
       VALUES (?, ?, 'FAILED', NULL, NULL, ?, ?, 0, NULL, NULL, '[]', 1, 'unknown', 1)
       ON CONFLICT (service_id) DO UPDATE SET
         scanner_version = excluded.scanner_version,
         status = 'FAILED',
         cursor_json = NULL,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at,
         resume_eligible = 0,
         checkpoint_provenance = NULL,
         block_class = 'unknown',
         invalidation_epoch = serialized_dcb_completeness_scanner_health.invalidation_epoch + 1`,
    ).bind(serviceId, this.scannerVersion, message, nowMs).run();
    // Covers both UPDATE and first-row INSERT invalidations; do not depend on
    // a lease-row trigger for the separate audit-ledger epoch.
    await this.deleteLedger(serviceId);
  }

  async globalReceiptMatches(serviceId: string, tag: string, obligation: SourceObligationFact): Promise<boolean> {
    const membership = obligation.localCommittedMembership[0];
    if (membership === undefined || obligation.localCommittedMembership.length !== 1 ||
      membership.serviceId !== serviceId || membership.eventId !== obligation.eventId || membership.tag !== tag) return false;
    const row = await this.database.prepare(
      `SELECT 1 AS joined
         FROM serialized_dcb_global_receipts AS receipt
         JOIN serialized_dcb_global_memberships AS membership
           ON membership.service_id = receipt.service_id AND membership.event_id = receipt.event_id
          AND membership.partition_tag = receipt.membership_tag AND membership.event_digest = receipt.event_digest
         JOIN dcb_events AS event
           ON event."ServiceId" = receipt.service_id AND event."Id" = receipt.event_id
          AND event."EventDigest" = receipt.event_digest
        WHERE receipt.service_id = ? AND receipt.partition_tag = ?
          AND receipt.obligation_sequence = ? AND receipt.event_id = ?
          AND receipt.event_digest = ? AND receipt.membership_tag = ?`,
    ).bind(serviceId, tag, obligation.obligationSequence, obligation.eventId, obligation.eventDigest, tag).first<D1Row>();
    return row !== null && row.joined === 1;
  }

  private async snapshotPartitions(serviceId: string): Promise<SourcePartitionSnapshot[]> {
    const result = await this.database.prepare(
      `SELECT service_id, partition_tag, last_obligation_sequence
         FROM serialized_dcb_source_partitions WHERE service_id = ?
        ORDER BY partition_tag COLLATE BINARY ASC`,
    ).bind(serviceId).all<D1Row>();
    const snapshots = result.results.map((row) => ({
      serviceId: asString(row.service_id, "source_partition.service_id"),
      tag: asString(row.partition_tag, "source_partition.partition_tag"),
      upperBoundSequence: asNumber(row.last_obligation_sequence, "source_partition.last_obligation_sequence"),
    }));
    const identities = new Set<string>();
    for (const snapshot of snapshots) {
      const identity = `${snapshot.serviceId}\u0000${snapshot.tag}`;
      if (identities.has(identity)) throw new Error(`source_partition_duplicate:${snapshot.tag}`);
      identities.add(identity);
    }
    return snapshots;
  }

  private assertSnapshotUniverseUnchanged(
    start: readonly SourcePartitionSnapshot[],
    end: readonly SourcePartitionSnapshot[],
  ): void {
    const startSet = new Set(start.map((entry) => `${entry.serviceId}\u0000${entry.tag}`));
    const endSet = new Set(end.map((entry) => `${entry.serviceId}\u0000${entry.tag}`));
    if (startSet.size !== endSet.size || [...startSet].some((entry) => !endSet.has(entry))) {
      throw new Error("source_partition_set_changed_during_scan");
    }
  }

  private assertStartPartitionsRetained(
    start: readonly SourcePartitionSnapshot[],
    end: readonly SourcePartitionSnapshot[],
  ): void {
    const endSet = new Set(end.map((entry) => `${entry.serviceId}\u0000${entry.tag}`));
    if (start.some((entry) => !endSet.has(`${entry.serviceId}\u0000${entry.tag}`))) {
      throw new ProofContradiction("source_partition_set_changed_during_scan");
    }
  }

  private assertNondecreasingBounds(
    start: readonly SourcePartitionSnapshot[],
    end: readonly SourcePartitionSnapshot[],
  ): void {
    const endBounds = new Map(end.map((entry) => [`${entry.serviceId}\u0000${entry.tag}`, entry.upperBoundSequence]));
    if (start.some((entry) => (endBounds.get(`${entry.serviceId}\u0000${entry.tag}`) ?? -1) < entry.upperBoundSequence)) {
      throw new ProofContradiction("source_partition_bound_regressed_during_scan");
    }
  }

  private assertPage(snapshot: SourcePartitionSnapshot, afterSequence: number, page: SourceObligationPage): void {
    if (page.serviceId !== snapshot.serviceId || page.tag !== snapshot.tag ||
      page.upperBoundSequence !== snapshot.upperBoundSequence || page.afterSequence !== afterSequence ||
      page.observedMaxSequence < snapshot.upperBoundSequence) {
      throw new Error(`source_page_snapshot_mismatch:${snapshot.tag}`);
    }
  }

  private async latestFindingPartitionTag(serviceId: string): Promise<string | null> {
    const row = await this.database.prepare(
      `SELECT partition_tag FROM serialized_dcb_completeness_findings
        WHERE service_id = ? AND partition_tag IS NOT NULL
        ORDER BY last_observed_at DESC, partition_tag COLLATE BINARY ASC LIMIT 1`,
    ).bind(serviceId).first<D1Row>();
    return row === null || row.partition_tag === null ? null : asString(row.partition_tag, "scanner_health.partition_tag");
  }

  private async appendObligationFinding(
    serviceId: string,
    tag: string,
    obligation: SourceObligationFact,
    nowMs: number,
  ): Promise<void> {
    await this.appendFinding(serviceId, {
      identity: findingIdentity(serviceId, tag, obligation),
      type: obligation.status === "poison" ? "GLOBAL_ARRAY_POISON_OBLIGATION" : "GLOBAL_ARRAY_RECEIPT_ABSENT",
      partitionTag: tag,
      obligationSequence: obligation.obligationSequence,
      eventId: obligation.eventId,
      eventDigest: obligation.eventDigest,
    }, nowMs);
  }

  private async appendFinding(serviceId: string, finding: CompletenessFindingInput, nowMs: number): Promise<void> {
    await this.database.prepare(
      `INSERT INTO serialized_dcb_completeness_findings
         (service_id, incident_identity, incident_type, partition_tag, obligation_sequence,
          event_id, event_digest, state, first_observed_at, last_observed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)
       ON CONFLICT (service_id, incident_identity) DO UPDATE SET last_observed_at = excluded.last_observed_at`,
    ).bind(
      serviceId,
      finding.identity,
      finding.type,
      finding.partitionTag,
      finding.obligationSequence,
      finding.eventId,
      finding.eventDigest,
      nowMs,
      nowMs,
    ).run();
  }
}

/** The acknowledgement payload carries facts from the same source envelope. */
export function globalReceiptAcknowledgement(message: DownstreamOutboxMessage, receivedAt: number) {
  return {
    deliveries: [{
      attemptId: message.attemptId,
      eventId: message.eventId,
      suid: message.suid,
      payload: message.payload,
      eventType: message.eventType,
      provenance: message.provenance,
      timestamp: message.timestamp,
      allocatorLineageId: message.allocatorLineageId,
      enqueuedAt: message.enqueuedAt,
      completeness: message.completeness,
    }],
    nowMs: receivedAt,
  };
}
