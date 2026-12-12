import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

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
  if (buffer.trim().length > 0) throw new Error("unterminated G174 migration statement");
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
    eventId: `g174-${tag}-${sequence}`,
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
  if (row === null) throw new Error("expected G174 health row");
  return row;
}

async function ledger(serviceId: string): Promise<Record<string, unknown> | null> {
  return database.prepare(
    "SELECT * FROM serialized_dcb_completeness_full_audit_ledger WHERE service_id = ?",
  ).bind(serviceId).first<Record<string, unknown>>();
}

/** Delete one partition during the walk so finishFullAudit sees a set change. */
function deletePartitionDuringWalk(
  partitionTag: string,
): GlobalCompletenessReconcilerOptions["globalReceiptMatcher"] {
  let deleted = false;
  return async (serviceId, tag, _obligation) => {
    if (!deleted && tag === partitionTag) {
      deleted = true;
      await database.prepare(
        "DELETE FROM serialized_dcb_source_partitions WHERE service_id = ? AND partition_tag = ?",
      ).bind(serviceId, partitionTag).run();
    }
    return true;
  };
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

describe("SDT-G174 finishFullAudit await", () => {
  it("routes a finish-time ProofContradiction on the physical-full path through handleExtendedScanError", async () => {
    const serviceId = `g174-physical-${crypto.randomUUID()}`;
    const tag = "room:g174:physical";
    await addObligation(serviceId, tag, 1);
    const now = { value: 10_000 };
    await expect(scanner(now, {
      globalReceiptMatcher: deletePartitionDuringWalk(tag),
    }).runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "BLOCK" },
    });
    expect(await health(serviceId)).toMatchObject({
      status: "BLOCK",
      block_class: "contradiction",
      resume_eligible: 0,
      cursor_json: null,
    });
    expect(String((await health(serviceId)).last_error)).toContain("source_partition_set_changed_during_scan");
    expect(await ledger(serviceId)).toBeNull();
  });

  it("routes a finish-time ProofContradiction on the marked-ledger path through handleExtendedScanError", async () => {
    const serviceId = `g174-ledger-${crypto.randomUUID()}`;
    const tagA = "room:g174:ledger:a";
    const tagB = "room:g174:ledger:b";
    const now = await prove(serviceId, [tagA, tagB], 20_000);
    await addObligation(serviceId, tagA, 2);
    await addObligation(serviceId, tagB, 2);
    now.value = 21_000;
    await expect(scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 }).runTick(serviceId))
      .resolves.toMatchObject({ ran: true, scan: { kind: "INCOMPLETE" } });
    expect(await ledger(serviceId)).toMatchObject({ scanner_version: MARKED_LEDGER_VERSION });

    await expireLease(serviceId);
    now.value = 22_000;
    await expect(scanner(now, {
      fullAuditPartitionBudget: 1,
      globalReceiptMatcher: deletePartitionDuringWalk(tagB),
    }).runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "BLOCK" },
    });
    expect(await health(serviceId)).toMatchObject({
      status: "BLOCK",
      block_class: "contradiction",
      resume_eligible: 0,
      cursor_json: null,
    });
    expect(String((await health(serviceId)).last_error)).toContain("source_partition_set_changed_during_scan");
    expect(await ledger(serviceId)).toBeNull();
  });
});
