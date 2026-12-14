import { env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  GlobalCompletenessReconciler,
  type GlobalCompletenessReconcilerOptions,
} from "../packages/dcb-runtime/src/completeness/GlobalCompletenessReconciler";
import {
  G44_SCANNER_VERSION,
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
const SUFFIX_ERROR = "source present/global receipt absent in full-audit suffix";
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
  if (buffer.trim().length > 0) throw new Error("unterminated G175 migration statement");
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
    eventId: `g175-${tag}-${sequence}`,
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
  if (row === null) throw new Error("expected G175 health row");
  return row;
}

async function ledger(serviceId: string): Promise<Record<string, unknown> | null> {
  return database.prepare(
    "SELECT * FROM serialized_dcb_completeness_full_audit_ledger WHERE service_id = ?",
  ).bind(serviceId).first<Record<string, unknown>>();
}

function aboveBoundGap(tag: string): GlobalCompletenessReconcilerOptions["globalReceiptMatcher"] {
  return async (_serviceId, partition, obligation) => !(partition === tag && obligation.obligationSequence === 2);
}

async function prove(serviceId: string, tags: readonly string[], at: number): Promise<{ value: number }> {
  for (const tag of tags) await addObligation(serviceId, tag, 1);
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe("SDT-G175 finish ledger consume + best-effort tag state", () => {
  it("removes the ledger after a HEALTHY finish and does not resume it next tick", async () => {
    const serviceId = `g175-healthy-${crypto.randomUUID()}`;
    const tag = "room:g175:healthy";
    const now = await prove(serviceId, [tag], 10_000);
    expect(await ledger(serviceId)).toBeNull();
    expect(await health(serviceId)).toMatchObject({ status: "HEALTHY", resume_eligible: 1 });

    await addObligation(serviceId, tag, 2);
    now.value = 11_000;
    await expect(scanner(now).runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "INCREMENTAL" },
    });
    expect(await ledger(serviceId)).toBeNull();
  });

  it("removes the ledger after a full-audit suffix finish", async () => {
    const serviceId = `g175-suffix-${crypto.randomUUID()}`;
    const tagA = "room:g175:suffix:a";
    const tagB = "room:g175:suffix:b";
    const tagC = "room:g175:suffix:c";
    const now = await prove(serviceId, [tagA, tagB], 20_000);
    const provenCursor = (await health(serviceId)).cursor_json;
    // New partition forces marked full audit (not incremental).
    await addObligation(serviceId, tagA, 2);
    await addObligation(serviceId, tagC, 1);
    now.value = 21_000;
    await expect(scanner(now, {
      contactBudget: 1,
      globalReceiptMatcher: aboveBoundGap(tagA),
    }).runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "BLOCK" },
    });
    expect(await ledger(serviceId)).toBeNull();
    expect(await health(serviceId)).toMatchObject({
      status: "BLOCK",
      block_class: "suffix",
      resume_eligible: 1,
      cursor_json: provenCursor,
      last_error: SUFFIX_ERROR,
    });
  });

  it("keeps finish health when writeTagState throws after a successful suffix publish", async () => {
    const serviceId = `g175-tagfail-${crypto.randomUUID()}`;
    const tag = "room:g175:tagfail";
    const now = await prove(serviceId, [tag], 30_000);
    const proven = await health(serviceId);
    await addObligation(serviceId, tag, 2);
    now.value = 31_000;

    // Physical full via reconcile: finishFullAudit is the only writeTagState caller
    // (through writeTagStatesBestEffort). Mid-walk incremental writeTagState is skipped.
    const proto = GlobalCompletenessReconciler.prototype as unknown as {
      writeTagState: (...args: unknown[]) => Promise<void>;
    };
    vi.spyOn(proto, "writeTagState").mockRejectedValue(new Error("forced tag-state failure"));

    await expect(scanner(now, {
      globalReceiptMatcher: aboveBoundGap(tag),
    }).reconcile(serviceId, now.value)).resolves.toMatchObject({
      kind: "BLOCK",
      findingCount: 1,
    });
    expect(await ledger(serviceId)).toBeNull();
    expect(await health(serviceId)).toMatchObject({
      status: "BLOCK",
      block_class: "suffix",
      resume_eligible: 1,
      cursor_json: proven.cursor_json,
      last_error: SUFFIX_ERROR,
    });
  });

  it("fence-rejected finish publish leaves health unchanged and does not delete the ledger", async () => {
    const serviceId = `g175-fence-${crypto.randomUUID()}`;
    const tagA = "room:g175:fence:a";
    const tagB = "room:g175:fence:b";
    const now = await prove(serviceId, [tagA, tagB], 40_000);
    await addObligation(serviceId, tagA, 2);
    await addObligation(serviceId, tagB, 2);
    now.value = 41_000;
    await expect(scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 }).runTick(serviceId))
      .resolves.toMatchObject({ ran: true, scan: { kind: "INCOMPLETE" } });
    expect(await ledger(serviceId)).toMatchObject({ scanner_version: MARKED_LEDGER_VERSION });
    const beforeHealth = await health(serviceId);

    await expireLease(serviceId);
    now.value = 42_000;
    // Finish publish uses database.batch; force empty RETURNING so the health write
    // is treated as fence-rejected. Ledger progress during continue may still update
    // via prepare(), but DELETE must not land without the health row.
    vi.spyOn(database, "batch").mockResolvedValue([
      { results: [], success: true, meta: { changes: 0, duration: 0, size_after: 0, last_row_id: 0, rows_read: 0, rows_written: 0, changed_db: false } },
      { results: [], success: true, meta: { changes: 0, duration: 0, size_after: 0, last_row_id: 0, rows_read: 0, rows_written: 0, changed_db: false } },
    ] as unknown as D1Result[]);

    await expect(scanner(now, { fullAuditPartitionBudget: 1 }).runTick(serviceId))
      .resolves.toMatchObject({ ran: false, reason: "fence_rejected" });
    expect(await health(serviceId)).toEqual(beforeHealth);
    expect(await ledger(serviceId)).not.toBeNull();
    expect(await ledger(serviceId)).toMatchObject({ scanner_version: MARKED_LEDGER_VERSION });
  });
});
