import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";

import {
  GlobalCompletenessReconciler,
  type GlobalCompletenessReconcilerOptions,
} from "../packages/dcb-runtime/src/completeness/GlobalCompletenessReconciler";
import {
  G44_SCANNER_VERSION,
  HARD_AUDIT_AGE_MS,
  type SourceObligationFact,
  type SourceObligationPage,
} from "../packages/dcb-runtime/src/completeness/types";
import { scheduledLiveProjectionMaximumSuid } from "../packages/dcb-runtime/src/cloudflare";
import { D1EventStore } from "../packages/dcb-runtime/src/store/D1EventStore";
import type { DownstreamOutboxMessage } from "../packages/dcb-runtime/src/downstream/types";
import { g32Message, g32Suid } from "./helpers/g32-fixtures";
import { applyG44D1Migration } from "./helpers/g44-d1-migration";
// @ts-expect-error Vite raw migration import.
import g32Migration from "../migrations/d1/g32/0001_dcb_events.sql?raw";
// @ts-expect-error Vite raw migration import.
import g165Migration from "../migrations/d1/g32/0024_completeness_incremental.sql?raw";
// @ts-expect-error Vite raw migration import.
import g165TemplateMigration from "../packages/create-dcb/template/migrations/d1/g32/0024_completeness_incremental.sql?raw";

type SourceInput = Readonly<{
  serviceId: string;
  tag: string;
  upperBoundSequence: number;
  afterSequence: number;
  limit: number;
}>;

const database = (env as unknown as { D1: D1Database }).D1;
const rows = new Map<string, SourceObligationFact[]>();
const requests: SourceInput[] = [];

function migrationStatements(sql: string): string[] {
  const lines = sql.replace(/^\s*--.*$/gm, "").split("\n");
  const statements: string[] = [];
  let buffer = "";
  let trigger = false;
  for (const line of lines) {
    if (buffer.length === 0 && line.trim().length === 0) continue;
    if (buffer.length === 0) trigger = /^CREATE TRIGGER\b/.test(line.trim());
    buffer += `${line}\n`;
    const complete = trigger ? /^END;\s*$/.test(line.trim()) : /;\s*$/.test(line.trim());
    if (complete) {
      statements.push(buffer.trim().replace(/;$/, ""));
      buffer = "";
      trigger = false;
    }
  }
  if (buffer.trim().length > 0) throw new Error("unterminated G165 migration statement");
  return statements;
}

function namespace(onFetch?: (input: SourceInput) => Promise<void>): DurableObjectNamespace {
  return {
    idFromName: (name: string) => name as unknown as DurableObjectId,
    get: () => ({
      async fetch(request: Request): Promise<Response> {
        const input = await request.json<SourceInput>();
        requests.push(input);
        await onFetch?.(input);
        const available = rows.get(`${input.serviceId}\u0000${input.tag}`) ?? [];
        const pageRows = available
          .filter((row) => row.obligationSequence > input.afterSequence && row.obligationSequence <= input.upperBoundSequence)
          .slice(0, input.limit);
        const last = pageRows.at(-1)?.obligationSequence ?? input.afterSequence;
        const page: SourceObligationPage = {
          ...input,
          observedMaxSequence: input.upperBoundSequence,
          rows: pageRows,
          hasMore: available.some((row) => row.obligationSequence > last && row.obligationSequence <= input.upperBoundSequence),
        };
        return Response.json(page);
      },
    }),
  } as unknown as DurableObjectNamespace;
}

function fact(message: DownstreamOutboxMessage): SourceObligationFact {
  return { ...message.completeness, eventId: message.eventId, status: "acknowledged" };
}

async function addObligation(serviceId: string, tag: string, sequence: number): Promise<DownstreamOutboxMessage> {
  const message = g32Message({
    serviceId,
    tag,
    eventId: `g165-${tag}-${sequence}`,
    suid: g32Suid(`${sequence}-${tag}`),
    obligationSequence: sequence,
  });
  const store = new D1EventStore(database);
  await store.initialize();
  await store.recordDelivery(message, sequence * 1_000);
  const key = `${serviceId}\u0000${tag}`;
  rows.set(key, [...(rows.get(key) ?? []), fact(message)]);
  return message;
}

async function expireLease(serviceId: string): Promise<void> {
  await database.prepare(
    "UPDATE serialized_dcb_completeness_tick_lease SET expires_at = 0, min_next_at = 0 WHERE service_id = ?",
  ).bind(serviceId).run();
}

function scanner(
  tags: DurableObjectNamespace,
  now: { value: number },
  options: Omit<GlobalCompletenessReconcilerOptions, "clock"> = {},
): GlobalCompletenessReconciler {
  return new GlobalCompletenessReconciler(database, tags, G44_SCANNER_VERSION, {
    ...options,
    clock: { now: () => now.value },
  });
}

async function health(serviceId: string): Promise<Record<string, unknown>> {
  const row = await database.prepare(
    "SELECT * FROM serialized_dcb_completeness_scanner_health WHERE service_id = ?",
  ).bind(serviceId).first<Record<string, unknown>>();
  if (row === null) throw new Error("expected G165 health row");
  return row;
}

async function ledger(serviceId: string): Promise<Record<string, unknown> | null> {
  return database.prepare(
    "SELECT * FROM serialized_dcb_completeness_full_audit_ledger WHERE service_id = ?",
  ).bind(serviceId).first<Record<string, unknown>>();
}

beforeAll(async () => {
  await database.batch((g32Migration as string).replace(/^\s*--.*$/gm, "")
    .split(";").map((sql) => sql.trim()).filter(Boolean).map((sql) => database.prepare(sql)));
  await applyG44D1Migration(database);
  const columns = await database.prepare(
    "SELECT name FROM pragma_table_info('serialized_dcb_completeness_scanner_health') WHERE name = 'resume_eligible'",
  ).all<{ name: string }>();
  if (columns.results.length === 0) {
    await database.batch(migrationStatements(g165Migration as string).map((sql) => database.prepare(sql)));
  }
});

describe("SDT-G165 incremental completeness", () => {
  it("keeps migration copies byte-identical and installs append-only/MAX-only guards", async () => {
    expect(g165TemplateMigration).toBe(g165Migration);
    const serviceId = `g165-guard-${crypto.randomUUID()}`;
    const tag = "room:g165:guard";
    const message = await addObligation(serviceId, tag, 1);
    await expect(database.prepare(
      "UPDATE serialized_dcb_global_receipts SET event_digest = event_digest WHERE service_id = ?",
    ).bind(serviceId).run()).rejects.toThrow(/append_only/);
    await expect(database.prepare(
      "DELETE FROM serialized_dcb_global_memberships WHERE service_id = ? AND event_id = ?",
    ).bind(serviceId, message.eventId).run()).rejects.toThrow(/append_only/);
    await expect(database.prepare(
      "UPDATE serialized_dcb_source_partitions SET last_obligation_sequence = 0 WHERE service_id = ? AND partition_tag = ?",
    ).bind(serviceId, tag).run()).rejects.toThrow(/watermark_regression/);
  });

  it("writes cursor v2, resumes incrementally with overlap contact, and coverage parses v2 tags", async () => {
    const serviceId = `g165-v2-${crypto.randomUUID()}`;
    const tag = "room:g165:v2";
    await addObligation(serviceId, tag, 1);
    await addObligation(serviceId, tag, 2);
    const now = { value: 10_000 };
    const source = namespace();
    const reconciler = scanner(source, now);
    await expect(reconciler.runTick(serviceId)).resolves.toMatchObject({ ran: true, scan: { kind: "FULL" } });
    const first = await health(serviceId);
    expect(first).toMatchObject({
      resume_eligible: 1,
      checkpoint_provenance: "v2-full",
      last_full_scan_at: 10_000,
      last_proof_refresh_at: 10_000,
      expected_tag_domain: JSON.stringify([tag]),
    });
    expect(JSON.parse(String(first.cursor_json))).toMatchObject({
      schema: "sdt-g165-completeness-cursor/v2",
      provenBy: "v2-full",
      tags: [{ tag, boundSequence: 2 }],
    });

    await addObligation(serviceId, tag, 3);
    await expireLease(serviceId);
    requests.length = 0;
    now.value = 11_000;
    await expect(reconciler.runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "INCREMENTAL", scannedObligations: 1 },
    });
    expect(requests).toContainEqual(expect.objectContaining({ tag, afterSequence: 1, upperBoundSequence: 3 }));
    const next = await health(serviceId);
    expect(next).toMatchObject({
      status: "HEALTHY",
      checkpoint_provenance: "v2-incremental",
      last_full_scan_at: 10_000,
      last_proof_refresh_at: 11_000,
    });
    await expect(reconciler.coverageForObligation(serviceId, tag, 3, 11_001)).resolves.toMatchObject({
      kind: "SETTLED",
    });
  });

  it.each(["FAILED", "UNKNOWN"] as const)(
    "%s with retained cursor cannot resume; the next tick performs a physical full",
    async (status) => {
      const serviceId = `g165-retained-${status}-${crypto.randomUUID()}`;
      const tag = `room:g165:retained:${status}`;
      await addObligation(serviceId, tag, 1);
      await addObligation(serviceId, tag, 2);
      const now = { value: 20_000 };
      const reconciler = scanner(namespace(), now);
      await reconciler.runTick(serviceId);
      const before = await health(serviceId);
      await database.prepare(
        `UPDATE serialized_dcb_completeness_scanner_health
            SET status = ?, resume_eligible = 0, checkpoint_provenance = NULL,
                last_error = 'mutant retained cursor', block_class = 'unknown',
                invalidation_epoch = invalidation_epoch + 1
          WHERE service_id = ?`,
      ).bind(status, serviceId).run();
      expect((await health(serviceId)).cursor_json).toBe(before.cursor_json);

      await expireLease(serviceId);
      requests.length = 0;
      now.value = 21_000;
      await expect(reconciler.runTick(serviceId)).resolves.toMatchObject({ ran: true, scan: { kind: "FULL" } });
      expect(requests).toContainEqual(expect.objectContaining({ tag, afterSequence: 0, upperBoundSequence: 2 }));
    },
  );

  it("allows suffix-only BLOCK to resume but clears authority on a contradiction", async () => {
    const serviceId = `g165-suffix-${crypto.randomUUID()}`;
    const tag = "room:g165:suffix";
    await addObligation(serviceId, tag, 1);
    await addObligation(serviceId, tag, 2);
    const now = { value: 30_000 };
    await scanner(namespace(), now).runTick(serviceId);
    await addObligation(serviceId, tag, 3);
    await expireLease(serviceId);
    now.value = 31_000;
    const blocked = scanner(namespace(), now, {
      globalReceiptMatcher: async (_serviceId, _tag, obligation) => obligation.obligationSequence !== 3,
    });
    await expect(blocked.runTick(serviceId)).resolves.toMatchObject({ ran: true, scan: { kind: "BLOCK" } });
    expect(await health(serviceId)).toMatchObject({ status: "BLOCK", block_class: "suffix", resume_eligible: 1 });

    await expireLease(serviceId);
    requests.length = 0;
    now.value = 32_000;
    await expect(scanner(namespace(), now, { globalReceiptMatcher: async () => true }).runTick(serviceId))
      .resolves.toMatchObject({ ran: true, scan: { kind: "INCREMENTAL" } });
    expect(requests).toContainEqual(expect.objectContaining({ afterSequence: 1, upperBoundSequence: 3 }));

    await database.prepare(
      `UPDATE serialized_dcb_completeness_scanner_health
          SET status = 'BLOCK', block_class = 'contradiction', resume_eligible = 0,
              checkpoint_provenance = NULL, cursor_json = NULL,
              invalidation_epoch = invalidation_epoch + 1
        WHERE service_id = ?`,
    ).bind(serviceId).run();
    expect(await health(serviceId)).toMatchObject({
      status: "BLOCK",
      block_class: "contradiction",
      cursor_json: null,
      resume_eligible: 0,
    });
  });

  it("uses proof-refresh STALE, while hard audit age reports audit_overdue and never SETTLED", async () => {
    const serviceId = `g165-age-${crypto.randomUUID()}`;
    const tag = "room:g165:age";
    await addObligation(serviceId, tag, 1);
    const now = { value: 40_000 };
    const reconciler = scanner(namespace(), now);
    await reconciler.runTick(serviceId);
    await expireLease(serviceId);
    now.value = 41_000;
    await reconciler.runTick(serviceId);
    const refreshed = await health(serviceId);
    expect(refreshed).toMatchObject({ last_full_scan_at: 40_000, last_proof_refresh_at: 41_000 });

    await expect(reconciler.readHealth(serviceId, 41_000 + 5 * 60_000 + 1)).resolves.toMatchObject({
      status: "STALE",
      lastError: "scanner_proof_refresh_stale",
    });
    await database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET status = 'HEALTHY', last_error = NULL WHERE service_id = ?",
    ).bind(serviceId).run();
    const overdueAt = 40_000 + HARD_AUDIT_AGE_MS + 1;
    await expect(reconciler.coverage(serviceId, overdueAt)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
      reason: "audit_overdue",
      frontierSuid: expect.any(String),
    });
  });

  it("resumes a bounded full ledger, records audit-start evidence age, and never maps INCOMPLETE to FULL", async () => {
    const serviceId = `g165-ledger-${crypto.randomUUID()}`;
    await addObligation(serviceId, "room:g165:ledger:a", 1);
    await addObligation(serviceId, "room:g165:ledger:b", 1);
    const now = { value: 50_000 };
    const reconciler = scanner(namespace(), now, { fullAuditPartitionBudget: 1 });
    const incomplete = await reconciler.runTick(serviceId);
    expect(incomplete).toMatchObject({
      ran: true,
      scan: { kind: "INCOMPLETE", remainingPartitions: 1, reason: "full_audit_incomplete" },
    });
    expect(scheduledLiveProjectionMaximumSuid(incomplete.ran ? incomplete.scan : undefined, g32Suid(1)))
      .toBe(g32Suid(1));
    expect(await health(serviceId)).toMatchObject({ status: "STALE", last_error: "full_audit_incomplete" });
    expect(await ledger(serviceId)).toMatchObject({ audit_started_at: 50_000, next_partition_index: 1 });

    // A non-invalidating health write changes the lease generation but must
    // not reset the audit ledger or its oldest evidence time.
    await database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET status = 'STALE', updated_at = updated_at + 1 WHERE service_id = ?",
    ).bind(serviceId).run();
    expect(await ledger(serviceId)).toMatchObject({ audit_started_at: 50_000, next_partition_index: 1 });

    await expireLease(serviceId);
    now.value = 51_000;
    await expect(reconciler.runTick(serviceId)).resolves.toMatchObject({ ran: true, scan: { kind: "FULL" } });
    expect(await health(serviceId)).toMatchObject({
      status: "HEALTHY",
      last_full_scan_at: 50_000,
      last_proof_refresh_at: 51_000,
    });
    expect(await ledger(serviceId)).toBeNull();
  });

  it("expires over-age ledger evidence and detector invalidation resets progress", async () => {
    const serviceId = `g165-ledger-expire-${crypto.randomUUID()}`;
    await addObligation(serviceId, "room:g165:expire:a", 1);
    await addObligation(serviceId, "room:g165:expire:b", 1);
    const now = { value: HARD_AUDIT_AGE_MS + 60_000 };
    const reconciler = scanner(namespace(), now, { fullAuditPartitionBudget: 1 });
    await reconciler.runTick(serviceId);
    await database.prepare(
      "UPDATE serialized_dcb_completeness_full_audit_ledger SET audit_started_at = ? WHERE service_id = ?",
    ).bind(59_999, serviceId).run();
    await expireLease(serviceId);
    now.value += 1;
    await expect(reconciler.runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "INCOMPLETE", reason: "full_audit_expired" },
    });
    expect(await health(serviceId)).not.toMatchObject({ status: "HEALTHY" });
    expect(await ledger(serviceId)).toMatchObject({ audit_started_at: now.value, next_partition_index: 0 });

    await reconciler.recordDetectorFailure(serviceId, new Error("mid-audit"), now.value + 1);
    expect(await health(serviceId)).toMatchObject({ status: "FAILED", resume_eligible: 0, cursor_json: null });
    expect(await ledger(serviceId)).toBeNull();
  });

  it("refuses domain shrink/NULL and prevents a fenced completion over detector failure", async () => {
    const serviceId = `g165-domain-${crypto.randomUUID()}`;
    const tagA = "room:g165:domain:a";
    const tagB = "room:g165:domain:b";
    await addObligation(serviceId, tagA, 1);
    await addObligation(serviceId, tagB, 1);
    const now = { value: 70_000 };
    const entered = vi.fn();
    const holder: { reconciler?: GlobalCompletenessReconciler } = {};
    const source = namespace(async (input) => {
      if (input.tag === tagB && entered.mock.calls.length === 0) {
        entered();
        await holder.reconciler!.recordDetectorFailure(serviceId, new Error("publication race"), now.value + 1);
      }
    });
    const reconciler = scanner(source, now, { fullAuditPartitionBudget: 2 });
    holder.reconciler = reconciler;
    await expect(reconciler.runTick(serviceId)).resolves.toEqual({ ran: false, reason: "fence_rejected" });
    expect(await health(serviceId)).toMatchObject({ status: "FAILED", resume_eligible: 0 });
    expect(await ledger(serviceId)).toBeNull();

    const repairService = `g165-domain-repair-${crypto.randomUUID()}`;
    await addObligation(repairService, tagA, 1);
    await addObligation(repairService, tagB, 1);
    await scanner(namespace(), now).runTick(repairService);
    await expect(database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET expected_tag_domain = ? WHERE service_id = ?",
    ).bind(JSON.stringify([tagA]), repairService).run()).rejects.toThrow(/domain_shrink/);
    await expect(database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET expected_tag_domain = NULL WHERE service_id = ?",
    ).bind(repairService).run()).rejects.toThrow();
  });

  it("migration seed refuses malformed snapshot cursors when a prior proof exists", async () => {
    // Re-apply the 0024 seed CASE against crafted rows; expressions must stay aligned with the migration.
    const readable = `g165-seed-ok-${crypto.randomUUID()}`;
    const malformed = `g165-seed-bad-${crypto.randomUUID()}`;
    const junk = `g165-seed-junk-${crypto.randomUUID()}`;
    const tag = "room:g165:seed";
    await database.batch([
      database.prepare(
        `INSERT INTO serialized_dcb_completeness_scanner_health
           (service_id, scanner_version, status, cursor_json, last_full_scan_at, last_error, updated_at,
            resume_eligible, checkpoint_provenance, last_proof_refresh_at, expected_tag_domain,
            expected_tag_domain_valid, block_class, invalidation_epoch)
         VALUES (?, ?, 'HEALTHY', ?, 1, NULL, 1, 0, NULL, 1, '[]', 1, NULL, 0)`,
      ).bind(
        readable,
        G44_SCANNER_VERSION,
        JSON.stringify({
          schema: "sdt-g58-settled-frontier/v1",
          snapshots: [{ serviceId: readable, tag, upperBoundSequence: 1 }],
          frontierSuid: null,
        }),
      ),
      database.prepare(
        `INSERT INTO serialized_dcb_completeness_scanner_health
           (service_id, scanner_version, status, cursor_json, last_full_scan_at, last_error, updated_at,
            resume_eligible, checkpoint_provenance, last_proof_refresh_at, expected_tag_domain,
            expected_tag_domain_valid, block_class, invalidation_epoch)
         VALUES (?, ?, 'HEALTHY', ?, 1, NULL, 1, 0, NULL, 1, '[]', 1, NULL, 0)`,
      ).bind(
        malformed,
        G44_SCANNER_VERSION,
        JSON.stringify({
          schema: "sdt-g58-settled-frontier/v1",
          snapshots: [{ tag: "", upperBoundSequence: -1 }],
          frontierSuid: null,
        }),
      ),
      database.prepare(
        `INSERT INTO serialized_dcb_completeness_scanner_health
           (service_id, scanner_version, status, cursor_json, last_full_scan_at, last_error, updated_at,
            resume_eligible, checkpoint_provenance, last_proof_refresh_at, expected_tag_domain,
            expected_tag_domain_valid, block_class, invalidation_epoch)
         VALUES (?, ?, 'HEALTHY', ?, 1, NULL, 1, 0, NULL, 1, '[]', 1, NULL, 0)`,
      ).bind(
        junk,
        G44_SCANNER_VERSION,
        JSON.stringify({ snapshots: [{ not: "a-tag" }] }),
      ),
    ]);
    const seed = migrationStatements(g165Migration as string).find((sql) =>
      sql.includes("SET last_proof_refresh_at = last_full_scan_at"));
    if (seed === undefined) throw new Error("missing 0024 seed UPDATE");
    await database.prepare(`${seed} WHERE service_id IN (?, ?, ?)`).bind(readable, malformed, junk).run();
    expect(await health(readable)).toMatchObject({
      expected_tag_domain_valid: 1,
      expected_tag_domain: JSON.stringify([tag]),
    });
    expect(await health(malformed)).toMatchObject({
      expected_tag_domain_valid: 0,
      expected_tag_domain: "[]",
    });
    expect(await health(junk)).toMatchObject({
      expected_tag_domain_valid: 0,
      expected_tag_domain: "[]",
    });
  });

  it("refuses full completion that would set last_full_scan_at behind a newer prior proof", async () => {
    const serviceId = `g165-scan-age-${crypto.randomUUID()}`;
    const tag = "room:g165:scan-age";
    await addObligation(serviceId, tag, 1);
    const now = { value: 80_000 };
    const reconciler = scanner(namespace(), now);
    await expect(reconciler.runTick(serviceId)).resolves.toMatchObject({ ran: true, scan: { kind: "FULL" } });
    expect(await health(serviceId)).toMatchObject({ last_full_scan_at: 80_000, status: "HEALTHY" });

    await database.prepare(
      `UPDATE serialized_dcb_completeness_scanner_health
          SET last_full_scan_at = 90_000, resume_eligible = 0, checkpoint_provenance = NULL
        WHERE service_id = ?`,
    ).bind(serviceId).run();
    await expireLease(serviceId);
    now.value = 85_000;
    await expect(reconciler.runTick(serviceId)).resolves.toEqual({ ran: false, reason: "fence_rejected" });
    const after = await health(serviceId);
    expect(after.last_full_scan_at).toBe(90_000);
    expect(JSON.parse(String(after.cursor_json)).lastFullAuditAt).toBe(80_000);
  });
});
