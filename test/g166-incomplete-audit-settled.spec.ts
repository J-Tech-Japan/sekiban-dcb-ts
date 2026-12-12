import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import {
  runGlobalCompletenessTick,
  type GlobalCompletenessTickEnvironment,
} from "../packages/dcb-runtime/src/completeness/CompletenessTick";
import {
  GlobalCompletenessReconciler,
  type GlobalCompletenessReconcilerOptions,
} from "../packages/dcb-runtime/src/completeness/GlobalCompletenessReconciler";
import {
  G44_HEALTH_STALE_AFTER_MS,
  G44_SCANNER_VERSION,
  HARD_AUDIT_AGE_MS,
  type SourceObligationFact,
  type SourceObligationPage,
} from "../packages/dcb-runtime/src/completeness/types";
import { D1EventStore } from "../packages/dcb-runtime/src/store/D1EventStore";
import type { DownstreamOutboxMessage } from "../packages/dcb-runtime/src/downstream/types";
import { g32Message, g32Suid } from "./helpers/g32-fixtures";
import { applyG44D1Migration } from "./helpers/g44-d1-migration";
// @ts-expect-error Vite raw migration import.
import g32Migration from "../migrations/d1/g32/0001_dcb_events.sql?raw";
// @ts-expect-error Vite raw migration import.
import g165Migration from "../migrations/d1/g32/0024_completeness_incremental.sql?raw";

type SourceInput = Readonly<{
  serviceId: string;
  tag: string;
  upperBoundSequence: number;
  afterSequence: number;
  limit: number;
}>;

const MARKED_LEDGER_VERSION = `${G44_SCANNER_VERSION}+below-bound-v1`;
const database = (env as unknown as { D1: D1Database }).D1;
const rows = new Map<string, SourceObligationFact[]>();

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
  if (buffer.trim().length > 0) throw new Error("unterminated G166 migration statement");
  return statements;
}

function namespace(): DurableObjectNamespace {
  return {
    idFromName: (name: string) => name as unknown as DurableObjectId,
    get: () => ({
      async fetch(request: Request): Promise<Response> {
        const input = await request.json<SourceInput>();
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

async function addObligation(serviceId: string, tag: string, sequence: number): Promise<void> {
  const message = g32Message({
    serviceId,
    tag,
    eventId: `g166-${tag}-${sequence}`,
    suid: g32Suid(`${sequence}-${tag}-${serviceId}`),
    obligationSequence: sequence,
  });
  const store = new D1EventStore(database);
  await store.initialize();
  await store.recordDelivery(message, sequence * 1_000);
  const key = `${serviceId}\u0000${tag}`;
  rows.set(key, [...(rows.get(key) ?? []), fact(message)]);
}

async function expireLease(serviceId: string): Promise<void> {
  await database.prepare(
    "UPDATE serialized_dcb_completeness_tick_lease SET expires_at = 0, min_next_at = 0 WHERE service_id = ?",
  ).bind(serviceId).run();
}

function scanner(
  now: { value: number },
  options: Omit<GlobalCompletenessReconcilerOptions, "clock"> = {},
): GlobalCompletenessReconciler {
  return new GlobalCompletenessReconciler(database, namespace(), G44_SCANNER_VERSION, {
    ...options,
    clock: { now: () => now.value },
  });
}

async function health(serviceId: string): Promise<Record<string, unknown>> {
  const row = await database.prepare(
    "SELECT * FROM serialized_dcb_completeness_scanner_health WHERE service_id = ?",
  ).bind(serviceId).first<Record<string, unknown>>();
  if (row === null) throw new Error("expected G166 health row");
  return row;
}

async function ledger(serviceId: string): Promise<Record<string, unknown> | null> {
  return database.prepare(
    "SELECT * FROM serialized_dcb_completeness_full_audit_ledger WHERE service_id = ?",
  ).bind(serviceId).first<Record<string, unknown>>();
}

function cursorOf(row: Record<string, unknown>): {
  scannerVersion: string;
  tags: ReadonlyArray<{ tag: string; boundSequence: number; boundEventId: string; boundDigest: string }>;
} {
  return JSON.parse(String(row.cursor_json));
}

/** Published 0.3.2 accepts a ledger only when scanner_version is the plain build. */
function published032AcceptsLedger(ledgerVersion: string): boolean {
  return ledgerVersion === G44_SCANNER_VERSION;
}

async function prove(serviceId: string, tags: readonly string[], at: number): Promise<{ value: number }> {
  for (const tag of tags) {
    await addObligation(serviceId, tag, 1);
    if (tag.endsWith(":z")) await addObligation(serviceId, tag, 2);
  }
  const now = { value: at };
  await expect(scanner(now).runTick(serviceId)).resolves.toMatchObject({ ran: true, scan: { kind: "FULL" } });
  await expireLease(serviceId);
  return now;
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

describe("SDT-G166 incomplete audit settled cursor", () => {
  it("keeps a covered obligation SETTLED under a marked incomplete audit", async () => {
    const serviceId = `g166-settled-${crypto.randomUUID()}`;
    const covered = "room:g166:settled:a";
    const proven = "room:g166:settled:z";
    const outside = "room:g166:settled:zz";
    const now = await prove(serviceId, [covered, proven], 10_000);
    await addObligation(serviceId, covered, 2);
    await addObligation(serviceId, outside, 1);
    now.value = 11_000;
    const reconciler = scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 });
    await expect(reconciler.runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "INCOMPLETE", reason: "full_audit_incomplete" },
    });

    const row = await health(serviceId);
    expect(row).toMatchObject({
      status: "STALE",
      last_error: "full_audit_incomplete",
      scanner_version: G44_SCANNER_VERSION,
      resume_eligible: 1,
    });
    expect(cursorOf(row).scannerVersion).toBe(G44_SCANNER_VERSION);
    expect(await ledger(serviceId)).toMatchObject({
      scanner_version: MARKED_LEDGER_VERSION,
      next_partition_index: 1,
    });
    expect(published032AcceptsLedger(MARKED_LEDGER_VERSION)).toBe(false);
    expect(published032AcceptsLedger(G44_SCANNER_VERSION)).toBe(true);

    await expect(reconciler.coverageForObligation(serviceId, covered, 1, now.value)).resolves.toMatchObject({
      kind: "SETTLED",
      health: { status: "STALE", lastError: "full_audit_incomplete" },
    });
    await expect(reconciler.coverageForObligation(serviceId, outside, 1, now.value)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
    });
    await expect(reconciler.coverage(serviceId, now.value)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
    });

    await database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET block_class = 'suffix' WHERE service_id = ?",
    ).bind(serviceId).run();
    await expect(reconciler.coverageForObligation(serviceId, covered, 1, now.value)).resolves.toMatchObject({
      kind: "SETTLED",
    });
  });

  it("blocks the shortcut when authority, age, freshness, or the ledger marker fails", async () => {
    const serviceId = `g166-fence-${crypto.randomUUID()}`;
    const covered = "room:g166:fence:a";
    const now = await prove(serviceId, [covered, "room:g166:fence:z"], 20_000);
    await addObligation(serviceId, covered, 2);
    await addObligation(serviceId, "room:g166:fence:zz", 1);
    now.value = 21_000;
    const reconciler = scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 });
    await reconciler.runTick(serviceId);
    const coveredAt = now.value;
    await expect(reconciler.coverageForObligation(serviceId, covered, 1, coveredAt)).resolves.toMatchObject({
      kind: "SETTLED",
    });

    await database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET resume_eligible = 0 WHERE service_id = ?",
    ).bind(serviceId).run();
    await expect(reconciler.coverageForObligation(serviceId, covered, 1, coveredAt)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
    });
    await database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET resume_eligible = 1 WHERE service_id = ?",
    ).bind(serviceId).run();

    const staleNow = G44_HEALTH_STALE_AFTER_MS + 1;
    await database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET updated_at = 0 WHERE service_id = ?",
    ).bind(serviceId).run();
    await expect(reconciler.coverageForObligation(serviceId, covered, 1, staleNow)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
    });
    expect((await health(serviceId)).cursor_json).not.toBeNull();
    await database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET updated_at = ? WHERE service_id = ?",
    ).bind(coveredAt, serviceId).run();

    await database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET last_full_scan_at = NULL WHERE service_id = ?",
    ).bind(serviceId).run();
    await expect(reconciler.coverageForObligation(serviceId, covered, 1, coveredAt)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
    });
    await database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET last_full_scan_at = ? WHERE service_id = ?",
    ).bind(20_000, serviceId).run();

    const overdueNow = HARD_AUDIT_AGE_MS + 2;
    await database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET last_full_scan_at = 1, updated_at = ? WHERE service_id = ?",
    ).bind(overdueNow, serviceId).run();
    await expect(reconciler.coverageForObligation(serviceId, covered, 1, overdueNow)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
    });
    await database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET last_full_scan_at = ? WHERE service_id = ?",
    ).bind(20_000, serviceId).run();

    await database.prepare(
      "UPDATE serialized_dcb_completeness_full_audit_ledger SET scanner_version = ? WHERE service_id = ?",
    ).bind(G44_SCANNER_VERSION, serviceId).run();
    await expect(reconciler.coverageForObligation(serviceId, covered, 1, coveredAt)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
    });
    await database.prepare(
      "DELETE FROM serialized_dcb_completeness_full_audit_ledger WHERE service_id = ?",
    ).bind(serviceId).run();
    await expect(reconciler.coverageForObligation(serviceId, covered, 1, coveredAt)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
    });
  });

  it("copies an unmarked ledger version forward and does not invent the marker", async () => {
    const serviceId = `g166-copy-${crypto.randomUUID()}`;
    const now = await prove(serviceId, ["room:g166:copy:a", "room:g166:copy:z"], 30_000);
    await addObligation(serviceId, "room:g166:copy:a", 2);
    await addObligation(serviceId, "room:g166:copy:zz", 1);
    now.value = 31_000;
    const reconciler = scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 });
    await reconciler.runTick(serviceId);
    await database.prepare(
      "UPDATE serialized_dcb_completeness_full_audit_ledger SET scanner_version = ? WHERE service_id = ?",
    ).bind(G44_SCANNER_VERSION, serviceId).run();
    await expireLease(serviceId);
    now.value = 32_000;
    await expect(reconciler.runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "INCOMPLETE", reason: "full_audit_incomplete" },
    });
    expect(await ledger(serviceId)).toMatchObject({
      scanner_version: G44_SCANNER_VERSION,
      next_partition_index: 2,
    });
    await expect(reconciler.coverageForObligation(serviceId, "room:g166:copy:a", 1, now.value)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
    });
  });

  it("deletes an unknown ledger version and starts a marked audit", async () => {
    const serviceId = `g166-unknown-${crypto.randomUUID()}`;
    const now = await prove(serviceId, ["room:g166:unknown:a", "room:g166:unknown:z"], 40_000);
    await addObligation(serviceId, "room:g166:unknown:a", 2);
    await addObligation(serviceId, "room:g166:unknown:zz", 1);
    now.value = 41_000;
    const reconciler = scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 });
    await reconciler.runTick(serviceId);
    expect(await ledger(serviceId)).toMatchObject({ next_partition_index: 1 });
    await database.prepare(
      "UPDATE serialized_dcb_completeness_full_audit_ledger SET scanner_version = ? WHERE service_id = ?",
    ).bind(`${G44_SCANNER_VERSION}+nope`, serviceId).run();
    await expireLease(serviceId);
    now.value = 42_000;
    await expect(reconciler.runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "INCOMPLETE", reason: "full_audit_incomplete" },
    });
    expect(await ledger(serviceId)).toMatchObject({
      scanner_version: MARKED_LEDGER_VERSION,
      next_partition_index: 1,
    });
  });

  it("revokes the cursor when a continuation sees a missing receipt at or below the retained bound", async () => {
    const serviceId = `g166-miss-${crypto.randomUUID()}`;
    const proven = "room:g166:miss:z";
    const now = await prove(serviceId, ["room:g166:miss:a", proven], 50_000);
    await addObligation(serviceId, "room:g166:miss:a", 2);
    await addObligation(serviceId, "room:g166:miss:zz", 1);
    now.value = 51_000;
    await scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 }).runTick(serviceId);
    expect(await ledger(serviceId)).toMatchObject({ next_partition_index: 1, scanner_version: MARKED_LEDGER_VERSION });
    expect((await health(serviceId)).cursor_json).not.toBeNull();

    await expireLease(serviceId);
    now.value = 52_000;
    const blocked = scanner(now, {
      contactBudget: 1,
      fullAuditPartitionBudget: 1,
      globalReceiptMatcher: async (_serviceId, tag, obligation) =>
        !(tag === proven && obligation.obligationSequence <= 2),
    });
    await expect(blocked.runTick(serviceId)).resolves.toMatchObject({ ran: true, scan: { kind: "BLOCK" } });
    expect(await health(serviceId)).toMatchObject({ status: "BLOCK", resume_eligible: 0, cursor_json: null });
    expect(await ledger(serviceId)).toBeNull();
    await expect(blocked.coverageForObligation(serviceId, proven, 2, now.value)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
    });
  });

  it("still revokes a below-bound gap on the next tick after freshness has expired", async () => {
    const serviceId = `g166-stale-${crypto.randomUUID()}`;
    const proven = "room:g166:stale:z";
    const now = await prove(serviceId, ["room:g166:stale:a", proven], 60_000);
    await addObligation(serviceId, "room:g166:stale:a", 2);
    await addObligation(serviceId, "room:g166:stale:zz", 1);
    now.value = 61_000;
    const reconciler = scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 });
    await reconciler.runTick(serviceId);
    await database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET updated_at = 0 WHERE service_id = ?",
    ).bind(serviceId).run();
    await expect(reconciler.coverageForObligation(serviceId, proven, 2, G44_HEALTH_STALE_AFTER_MS + 1)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
    });
    expect((await health(serviceId)).cursor_json).not.toBeNull();

    // Advance the tick clock past freshness while updated_at stays 0 so E must
    // still revoke under A.2-only eligibility (not A's freshness fence).
    now.value = 61_000 + G44_HEALTH_STALE_AFTER_MS + 1;
    await expireLease(serviceId);
    const blocked = scanner(now, {
      contactBudget: 1,
      fullAuditPartitionBudget: 1,
      globalReceiptMatcher: async (_serviceId, tag, obligation) =>
        !(tag === proven && obligation.obligationSequence <= 2),
    });
    await expect(blocked.runTick(serviceId)).resolves.toMatchObject({ ran: true, scan: { kind: "BLOCK" } });
    expect(await health(serviceId)).toMatchObject({ resume_eligible: 0, cursor_json: null });
    expect(await ledger(serviceId)).toBeNull();
    await expect(blocked.coverageForObligation(serviceId, proven, 1, now.value)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
    });
  });

  it("revokes when the retained bound event id changes and the receipt is still present", async () => {
    const serviceId = `g166-id-${crypto.randomUUID()}`;
    const proven = "room:g166:id:z";
    const now = await prove(serviceId, ["room:g166:id:a", proven], 70_000);
    await addObligation(serviceId, "room:g166:id:a", 2);
    await addObligation(serviceId, "room:g166:id:zz", 1);
    now.value = 71_000;
    await scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 }).runTick(serviceId);
    const bound = cursorOf(await health(serviceId)).tags.find((tag) => tag.tag === proven);
    if (bound === undefined) throw new Error("missing retained tag");
    const key = `${serviceId}\u0000${proven}`;
    rows.set(key, (rows.get(key) ?? []).map((row) => row.obligationSequence === bound.boundSequence
      ? { ...row, eventId: `${row.eventId}:rewritten` }
      : row));

    await expireLease(serviceId);
    now.value = 72_000;
    const blocked = scanner(now, {
      contactBudget: 1,
      fullAuditPartitionBudget: 1,
      globalReceiptMatcher: async () => true,
    });
    await expect(blocked.runTick(serviceId)).resolves.toMatchObject({ ran: true, scan: { kind: "BLOCK" } });
    expect(await health(serviceId)).toMatchObject({ resume_eligible: 0, cursor_json: null });
    expect(await ledger(serviceId)).toBeNull();
  });

  it("does not contradict when a tag grows past an unchanged retained bound", async () => {
    const serviceId = `g166-grow-${crypto.randomUUID()}`;
    const covered = "room:g166:grow:a";
    const now = await prove(serviceId, [covered, "room:g166:grow:z"], 80_000);
    await addObligation(serviceId, covered, 2);
    await addObligation(serviceId, "room:g166:grow:zz", 1);
    now.value = 81_000;
    const reconciler = scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 });
    await expect(reconciler.runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "INCOMPLETE", reason: "full_audit_incomplete" },
    });
    expect(await health(serviceId)).toMatchObject({
      status: "STALE",
      last_error: "full_audit_incomplete",
      resume_eligible: 1,
    });
    await expect(reconciler.coverageForObligation(serviceId, covered, 1, now.value)).resolves.toMatchObject({
      kind: "SETTLED",
    });
    await expect(reconciler.coverageForObligation(serviceId, covered, 2, now.value)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
    });
  });

  it("keeps the cursor when the only new gap is above the retained bound", async () => {
    const serviceId = `g166-above-${crypto.randomUUID()}`;
    const covered = "room:g166:above:a";
    const now = await prove(serviceId, [covered, "room:g166:above:z"], 85_000);
    await addObligation(serviceId, covered, 2);
    await addObligation(serviceId, "room:g166:above:zz", 1);
    now.value = 86_000;
    const reconciler = scanner(now, {
      contactBudget: 1,
      fullAuditPartitionBudget: 1,
      globalReceiptMatcher: async (_serviceId, tag, obligation) => !(tag === covered && obligation.obligationSequence === 2),
    });
    await expect(reconciler.runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "INCOMPLETE", reason: "full_audit_incomplete" },
    });
    expect(await health(serviceId)).toMatchObject({
      resume_eligible: 1,
      last_error: "full_audit_incomplete",
    });
    expect(await ledger(serviceId)).toMatchObject({ next_partition_index: 1 });
    await expect(reconciler.coverageForObligation(serviceId, covered, 1, now.value)).resolves.toMatchObject({
      kind: "SETTLED",
    });
  });

  it("writes a plain scanner version on health and cursor after a marked audit completes", async () => {
    const serviceId = `g166-done-${crypto.randomUUID()}`;
    const covered = "room:g166:done:a";
    const now = await prove(serviceId, [covered, "room:g166:done:z"], 90_000);
    await addObligation(serviceId, covered, 2);
    await addObligation(serviceId, "room:g166:done:zz", 1);
    now.value = 91_000;
    const reconciler = scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 });
    await reconciler.runTick(serviceId);
    expect(String((await ledger(serviceId))?.scanner_version)).toBe(MARKED_LEDGER_VERSION);
    expect((await health(serviceId)).scanner_version).toBe(G44_SCANNER_VERSION);

    await expireLease(serviceId);
    now.value = 92_000;
    await reconciler.runTick(serviceId);
    await expireLease(serviceId);
    now.value = 93_000;
    await expect(reconciler.runTick(serviceId)).resolves.toMatchObject({ ran: true, scan: { kind: "FULL" } });
    const done = await health(serviceId);
    expect(done).toMatchObject({ status: "HEALTHY", scanner_version: G44_SCANNER_VERSION });
    expect(cursorOf(done).scannerVersion).toBe(G44_SCANNER_VERSION);
    expect(String(done.cursor_json)).not.toContain("+below-bound-v1");
    expect(await ledger(serviceId)).toBeNull();

    await expireLease(serviceId);
    now.value = 94_000;
    await expect(reconciler.runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "INCREMENTAL" },
    });
  });

  it("marks a ledger created by an expired-audit restart", async () => {
    const serviceId = `g166-expire-${crypto.randomUUID()}`;
    const now = await prove(serviceId, ["room:g166:expire:a", "room:g166:expire:b"], HARD_AUDIT_AGE_MS + 50_000);
    await addObligation(serviceId, "room:g166:expire:a", 2);
    await addObligation(serviceId, "room:g166:expire:c", 1);
    now.value = HARD_AUDIT_AGE_MS + 51_000;
    const reconciler = scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 });
    await reconciler.runTick(serviceId);
    await database.prepare(
      "UPDATE serialized_dcb_completeness_full_audit_ledger SET audit_started_at = ? WHERE service_id = ?",
    ).bind(59_999, serviceId).run();
    await expireLease(serviceId);
    now.value = HARD_AUDIT_AGE_MS + 60_000;
    await expect(reconciler.runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "INCOMPLETE", reason: "full_audit_expired" },
    });
    expect(await ledger(serviceId)).toMatchObject({
      scanner_version: MARKED_LEDGER_VERSION,
      next_partition_index: 0,
    });
    expect((await health(serviceId)).scanner_version).toBe(G44_SCANNER_VERSION);
  });

  it("forwards contact and full-audit budgets through the tick options", async () => {
    const serviceId = `g166-budget-${crypto.randomUUID()}`;
    const now = await prove(serviceId, ["room:g166:budget:a"], 110_000);
    await addObligation(serviceId, "room:g166:budget:b", 1);
    await addObligation(serviceId, "room:g166:budget:c", 1);
    now.value = 111_000;
    const result = await runGlobalCompletenessTick({
      D1: database,
      TAG: namespace(),
      SDT_SERVICE_ID: serviceId,
    } as GlobalCompletenessTickEnvironment, {
      clock: { now: () => now.value },
      contactBudget: 1,
      fullAuditPartitionBudget: 1,
    });
    expect(result).toMatchObject({
      ran: true,
      scan: { kind: "INCOMPLETE", remainingPartitions: 2, reason: "full_audit_incomplete" },
    });
  });

  it("removes the shortcut when a detector failure invalidates the incomplete audit", async () => {
    const serviceId = `g166-detector-${crypto.randomUUID()}`;
    const covered = "room:g166:detector:a";
    const now = await prove(serviceId, [covered, "room:g166:detector:z"], 120_000);
    await addObligation(serviceId, covered, 2);
    await addObligation(serviceId, "room:g166:detector:zz", 1);
    now.value = 121_000;
    const reconciler = scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 });
    await reconciler.runTick(serviceId);
    await reconciler.recordDetectorFailure(serviceId, new Error("mid-audit"), now.value + 1);
    expect(await health(serviceId)).toMatchObject({ status: "FAILED", resume_eligible: 0, cursor_json: null });
    expect(await ledger(serviceId)).toBeNull();
    await expect(reconciler.coverageForObligation(serviceId, covered, 1, now.value + 1)).resolves.toMatchObject({
      kind: "BLOCK/UNSETTLED",
    });
  });
});
