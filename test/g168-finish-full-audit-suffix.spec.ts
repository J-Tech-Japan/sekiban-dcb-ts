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
  if (buffer.trim().length > 0) throw new Error("unterminated G168 migration statement");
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
    eventId: `g168-${tag}-${sequence}`,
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
  if (row === null) throw new Error("expected G168 health row");
  return row;
}

async function ledger(serviceId: string): Promise<Record<string, unknown> | null> {
  return database.prepare(
    "SELECT * FROM serialized_dcb_completeness_full_audit_ledger WHERE service_id = ?",
  ).bind(serviceId).first<Record<string, unknown>>();
}

async function tagStates(serviceId: string): Promise<ReadonlyArray<{
  partition_tag: string;
  bound_sequence: number;
  block_class: string | null;
}>> {
  const result = await database.prepare(
    `SELECT partition_tag, bound_sequence, block_class
       FROM serialized_dcb_completeness_tag_state
      WHERE service_id = ?
      ORDER BY partition_tag COLLATE BINARY ASC`,
  ).bind(serviceId).all<{ partition_tag: string; bound_sequence: number; block_class: string | null }>();
  return result.results;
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

describe("SDT-G168 finishFullAudit suffix", () => {
  it("keeps the cursor when a marked full audit finds only an above-bound gap", async () => {
    const serviceId = `g168-suffix-${crypto.randomUUID()}`;
    const tagA = "room:g168:suffix:a";
    const tagB = "room:g168:suffix:b";
    const tagC = "room:g168:suffix:c";
    const now = await prove(serviceId, [tagA, tagB], 10_000);
    const proven = await health(serviceId);
    await addObligation(serviceId, tagA, 2);
    await addObligation(serviceId, tagC, 1);
    now.value = 11_000;
    const blocked = scanner(now, {
      contactBudget: 1,
      globalReceiptMatcher: aboveBoundGap(tagA),
    });
    await expect(blocked.runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "BLOCK" },
    });

    const row = await health(serviceId);
    expect(row).toMatchObject({
      status: "BLOCK",
      block_class: "suffix",
      resume_eligible: 1,
      cursor_json: proven.cursor_json,
      last_full_scan_at: 10_000,
      checkpoint_provenance: "v2-full",
      last_error: SUFFIX_ERROR,
      invalidation_epoch: proven.invalidation_epoch,
      expected_tag_domain: JSON.stringify([tagA, tagB, tagC]),
    });
    expect(await ledger(serviceId)).toBeNull();
    expect(await tagStates(serviceId)).toEqual([
      { partition_tag: tagA, bound_sequence: 1, block_class: "suffix" },
      { partition_tag: tagB, bound_sequence: 1, block_class: "suffix" },
      { partition_tag: tagC, bound_sequence: 1, block_class: "suffix" },
    ]);

    await expireLease(serviceId);
    now.value = 12_000;
    await expect(scanner(now, { globalReceiptMatcher: async () => true }).runTick(serviceId))
      .resolves.toMatchObject({ ran: true, scan: { kind: "INCREMENTAL" } });
  });

  it("keeps the cursor when a physical full scan finds only an above-bound gap", async () => {
    const serviceId = `g168-physical-${crypto.randomUUID()}`;
    const tag = "room:g168:physical:a";
    const now = await prove(serviceId, [tag], 20_000);
    const proven = await health(serviceId);
    await addObligation(serviceId, tag, 2);
    now.value = 21_000;
    await expect(scanner(now, { globalReceiptMatcher: aboveBoundGap(tag) }).reconcile(serviceId, now.value))
      .resolves.toMatchObject({ kind: "BLOCK", findingCount: 1 });

    expect(await health(serviceId)).toMatchObject({
      status: "BLOCK",
      block_class: "suffix",
      resume_eligible: 1,
      cursor_json: proven.cursor_json,
      last_full_scan_at: 20_000,
      checkpoint_provenance: "v2-full",
      last_error: SUFFIX_ERROR,
    });
    expect(await tagStates(serviceId)).toEqual([
      { partition_tag: tag, bound_sequence: 1, block_class: "suffix" },
    ]);

    await expireLease(serviceId);
    now.value = 22_000;
    await expect(scanner(now, { globalReceiptMatcher: async () => true }).runTick(serviceId))
      .resolves.toMatchObject({ ran: true, scan: { kind: "INCREMENTAL" } });
  });

  it("clears the cursor when an unmarked ledger finishes with findings", async () => {
    const serviceId = `g168-unmarked-${crypto.randomUUID()}`;
    const tagA = "room:g168:unmarked:a";
    const tagB = "room:g168:unmarked:b";
    const now = await prove(serviceId, [tagA, tagB], 30_000);
    await addObligation(serviceId, tagA, 2);
    await addObligation(serviceId, tagB, 2);
    now.value = 31_000;
    const options = {
      contactBudget: 1,
      fullAuditPartitionBudget: 1,
      globalReceiptMatcher: aboveBoundGap(tagA),
    };
    await expect(scanner(now, options).runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "INCOMPLETE", reason: "full_audit_incomplete" },
    });
    expect(await ledger(serviceId)).toMatchObject({
      scanner_version: MARKED_LEDGER_VERSION,
      finding_count: 1,
    });
    expect((await health(serviceId)).cursor_json).not.toBeNull();

    await database.prepare(
      "UPDATE serialized_dcb_completeness_full_audit_ledger SET scanner_version = ? WHERE service_id = ?",
    ).bind(G44_SCANNER_VERSION, serviceId).run();
    await expireLease(serviceId);
    now.value = 32_000;
    await expect(scanner(now, options).runTick(serviceId)).resolves.toMatchObject({
      ran: true,
      scan: { kind: "BLOCK" },
    });
    expect(await health(serviceId)).toMatchObject({
      status: "BLOCK",
      block_class: "contradiction",
      resume_eligible: 0,
      cursor_json: null,
      last_error: "source present/global receipt absent during full audit",
    });
    expect(await ledger(serviceId)).toBeNull();

    await expireLease(serviceId);
    now.value = 33_000;
    await expect(scanner(now, { globalReceiptMatcher: async () => true }).runTick(serviceId))
      .resolves.toMatchObject({ ran: true, scan: { kind: "FULL" } });
  });

  it("clears the cursor when a marked ledger has no retained authority", async () => {
    const serviceId = `g168-no-authority-${crypto.randomUUID()}`;
    const tagA = "room:g168:authority:a";
    const tagB = "room:g168:authority:b";
    const now = await prove(serviceId, [tagA, tagB], 40_000);
    await addObligation(serviceId, tagA, 2);
    await addObligation(serviceId, tagB, 2);
    now.value = 41_000;
    await expect(scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 }).runTick(serviceId))
      .resolves.toMatchObject({ ran: true, scan: { kind: "INCOMPLETE" } });
    expect(await ledger(serviceId)).toMatchObject({ scanner_version: MARKED_LEDGER_VERSION });

    await database.prepare(
      "UPDATE serialized_dcb_completeness_scanner_health SET resume_eligible = 0 WHERE service_id = ?",
    ).bind(serviceId).run();
    await expireLease(serviceId);
    now.value = 42_000;
    await expect(scanner(now, {
      contactBudget: 1,
      fullAuditPartitionBudget: 1,
      globalReceiptMatcher: aboveBoundGap(tagB),
    }).runTick(serviceId)).resolves.toMatchObject({ ran: true, scan: { kind: "BLOCK" } });
    expect(await health(serviceId)).toMatchObject({
      status: "BLOCK",
      block_class: "contradiction",
      resume_eligible: 0,
      cursor_json: null,
    });
    expect(await ledger(serviceId)).toBeNull();

    await expireLease(serviceId);
    now.value = 43_000;
    await expect(scanner(now, { globalReceiptMatcher: async () => true }).runTick(serviceId))
      .resolves.toMatchObject({ ran: true, scan: { kind: "FULL" } });
  });

  it("clears the cursor when a marked ledger keeps only a v1 cursor", async () => {
    const serviceId = `g168-v1-${crypto.randomUUID()}`;
    const tagA = "room:g168:v1:a";
    const tagB = "room:g168:v1:b";
    const now = await prove(serviceId, [tagA, tagB], 50_000);
    await addObligation(serviceId, tagA, 2);
    await addObligation(serviceId, tagB, 2);
    now.value = 51_000;
    await expect(scanner(now, { contactBudget: 1, fullAuditPartitionBudget: 1 }).runTick(serviceId))
      .resolves.toMatchObject({ ran: true, scan: { kind: "INCOMPLETE" } });
    await database.prepare(
      `UPDATE serialized_dcb_completeness_scanner_health
          SET cursor_json = ?
        WHERE service_id = ?`,
    ).bind(JSON.stringify({
      schema: "sdt-g58-settled-frontier/v1",
      snapshots: [],
      frontierSuid: null,
    }), serviceId).run();
    await expireLease(serviceId);
    now.value = 52_000;
    await expect(scanner(now, {
      fullAuditPartitionBudget: 1,
      globalReceiptMatcher: aboveBoundGap(tagB),
    }).runTick(serviceId)).resolves.toMatchObject({ ran: true, scan: { kind: "BLOCK" } });
    expect(await health(serviceId)).toMatchObject({
      status: "BLOCK",
      block_class: "contradiction",
      resume_eligible: 0,
      cursor_json: null,
    });
    expect(await ledger(serviceId)).toBeNull();
  });

  it("clears the cursor when a marked audit sees a gap at the retained bound", async () => {
    const serviceId = `g168-below-${crypto.randomUUID()}`;
    const tagA = "room:g168:below:a";
    const tagB = "room:g168:below:b";
    const tagC = "room:g168:below:c";
    const now = await prove(serviceId, [tagA, tagB], 60_000);
    await addObligation(serviceId, tagA, 2);
    await addObligation(serviceId, tagC, 1);
    now.value = 61_000;
    const blocked = scanner(now, {
      contactBudget: 1,
      globalReceiptMatcher: async (_serviceId, tag, obligation) =>
        !(tag === tagA && obligation.obligationSequence <= 1),
    });
    await expect(blocked.runTick(serviceId)).resolves.toMatchObject({ ran: true, scan: { kind: "BLOCK" } });
    expect(await health(serviceId)).toMatchObject({
      status: "BLOCK",
      block_class: "contradiction",
      resume_eligible: 0,
      cursor_json: null,
    });
    expect(String((await health(serviceId)).last_error)).toContain("global_proof_missing_below_bound");
    expect(await ledger(serviceId)).toBeNull();

    await expireLease(serviceId);
    now.value = 62_000;
    await expect(scanner(now, { globalReceiptMatcher: async () => true }).runTick(serviceId))
      .resolves.toMatchObject({ ran: true, scan: { kind: "FULL" } });
  });
});
