import { createExecutionContext, createScheduledController, env } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";

import {
  createCloudflareOnlyRuntimeWorker,
  scheduledLiveProjectionMaximumSuid,
  type CloudflareOnlyEnv,
} from "../packages/dcb-runtime/src/cloudflare";
import {
  GlobalCompletenessReconciler,
  G44_HEALTH_STALE_AFTER_MS,
  runGlobalCompletenessTick,
} from "../packages/dcb-runtime/src/index";
import { D1EventStore } from "../packages/dcb-runtime/src/store/D1EventStore";
import { g32Message, g32Suid } from "./helpers/g32-fixtures";
import { applyG44D1Migration, applyG164TickLeaseMigration } from "./helpers/g44-d1-migration";
// @ts-expect-error Vite raw migration import.
import g32Migration from "../migrations/d1/g32/0001_dcb_events.sql?raw";

const database = (env as unknown as { D1: D1Database }).D1;
const leaseTable = "serialized_dcb_completeness_tick_lease";
const healthTable = "serialized_dcb_completeness_scanner_health";
const tag = "room:g164";
const deployment = (serviceId = `g164-${crypto.randomUUID()}`, tags = source()) => ({
  D1: database, TAG: tags, SDT_SERVICE_ID: serviceId,
});

function source(fetch: (request: Request) => Promise<Response> = async () => {
  throw new Error("unexpected source scan");
}): DurableObjectNamespace {
  return { idFromName: (name: string) => name, get: () => ({ fetch }) } as unknown as DurableObjectNamespace;
}

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => { open = resolve; });
  return { ready, open };
}

async function seedSource(serviceId: string) {
  const message = g32Message({ serviceId, tag, eventId: "g164-proof", suid: g32Suid(1), obligationSequence: 1 });
  const store = new D1EventStore(database);
  await store.initialize();
  await store.recordDelivery(message, 1_000);
  return async (request: Request): Promise<Response> => {
    const snapshot = await request.json<{ afterSequence: number; serviceId: string; tag: string; upperBoundSequence: number }>();
    expect(snapshot).toMatchObject({ serviceId, tag, afterSequence: 0, upperBoundSequence: 1 });
    return Response.json({
      ...snapshot,
      observedMaxSequence: 1,
      rows: [{ ...message.completeness, eventId: message.eventId, status: "acknowledged" }],
      hasMore: false,
    });
  };
}

function health(serviceId: string) {
  return database.prepare(`SELECT * FROM ${healthTable} WHERE service_id = ?`).bind(serviceId).first();
}

function lease(serviceId: string) {
  return database.prepare(`SELECT * FROM ${leaseTable} WHERE service_id = ?`).bind(serviceId).first();
}

async function expireLease(serviceId: string) {
  await database.prepare(`UPDATE ${leaseTable} SET expires_at = 0, min_next_at = 0 WHERE service_id = ?`)
    .bind(serviceId).run();
}

function healthy(serviceId: string, lastFullScanAt: number, version: string, frontier = g32Suid(1)) {
  return database.prepare(
    `INSERT INTO ${healthTable}
       (service_id, scanner_version, status, cursor_json, last_full_scan_at, updated_at)
     VALUES (?, ?, 'HEALTHY', ?, ?, ?)
     ON CONFLICT (service_id) DO UPDATE SET status = excluded.status,
       scanner_version = excluded.scanner_version, cursor_json = excluded.cursor_json,
       last_full_scan_at = excluded.last_full_scan_at, updated_at = excluded.updated_at`,
  ).bind(
    serviceId, version, JSON.stringify({ schema: "sdt-g58-settled-frontier/v1", snapshots: [], frontierSuid: frontier }),
    lastFullScanAt, lastFullScanAt,
  ).run();
}

beforeAll(async () => {
  await database.batch((g32Migration as string).replace(/^\s*--.*$/gm, "")
    .split(";").map((sql) => sql.trim()).filter(Boolean).map((sql) => database.prepare(sql)));
  await applyG44D1Migration(database);
});

describe("SDT-G164 fenced global completeness tick", () => {
  it("fails closed without migration, and scheduled polls only through the retained frontier", async () => {
    await database.batch([
      database.prepare("DROP TRIGGER serialized_dcb_completeness_tick_health_insert"),
      database.prepare("DROP TRIGGER serialized_dcb_completeness_tick_health_update"),
      database.prepare(`DROP TABLE ${leaseTable}`),
    ]);
    try {
      const fixture = deployment();
      const serviceId = fixture.SDT_SERVICE_ID;
      const skipped = await runGlobalCompletenessTick(fixture);
      expect(skipped).toEqual({ ran: false, reason: "lease_storage_missing" });
      expect(await new GlobalCompletenessReconciler(database, fixture.TAG).reconcile(serviceId, Date.now()))
        .toEqual({ kind: "FAILED", error: "lease_storage_missing" });

      const beforeLiveProjectionPoll = vi.fn();
      const onOutcome = vi.fn();
      const worker = createCloudflareOnlyRuntimeWorker({
        beforeLiveProjectionPoll, liveProjectionPollObserver: { onOutcome },
      });
      const scheduled = () => worker.scheduled!(
        createScheduledController(), fixture as CloudflareOnlyEnv, createExecutionContext(),
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await scheduled();
        expect(warn).toHaveBeenCalledWith("global_completeness_tick_skipped", { serviceId, reason: "lease_storage_missing" });
      } finally {
        warn.mockRestore();
      }
      expect(await health(serviceId)).toBeNull();
      expect(onOutcome).toHaveBeenCalledWith(expect.objectContaining({
        outcome: "explicitly-gated", reason: "retained_frontier_unproven",
      }));

      await healthy(serviceId, 1_000, "prior");
      const scanner = new GlobalCompletenessReconciler(database, fixture.TAG);
      await scanner.recordDetectorFailure(serviceId, new Error("pre-migration detector failure"), 2_000);
      const prior = await health(serviceId);
      onOutcome.mockClear();
      await scheduled();
      expect(await health(serviceId)).toEqual(prior);
      expect(onOutcome).toHaveBeenCalledWith(expect.objectContaining({
        outcome: "explicitly-gated", reason: "retained_frontier_fence",
      }));
      expect(beforeLiveProjectionPoll).not.toHaveBeenCalled();

      expect(scheduledLiveProjectionMaximumSuid(skipped.ran ? skipped.scan : undefined, g32Suid(1))).toBe(g32Suid(1));
      expect(scheduledLiveProjectionMaximumSuid(undefined, undefined)).toBeNull();
      expect(scheduledLiveProjectionMaximumSuid({ kind: "FULL" }, g32Suid(1))).toBeUndefined();
    } finally {
      await applyG164TickLeaseMigration(database);
    }
  });

  it("skips a live holder, then throttles a repeat tick without blocking other services", async () => {
    const { SDT_SERVICE_ID: serviceId } = deployment();
    const page = await seedSource(serviceId);
    const enter = gate();
    const resume = gate();
    const tags = source(vi.fn(async (request: Request) => {
      enter.open();
      await resume.ready;
      return page(request);
    }));
    const fixture = deployment(serviceId, tags);
    const first = runGlobalCompletenessTick(fixture);
    await enter.ready;
    try {
      expect(await runGlobalCompletenessTick(fixture)).toEqual({ ran: false, reason: "lease_held" });
      expect(await health(serviceId)).toBeNull();
      expect(await runGlobalCompletenessTick(deployment())).toMatchObject({ ran: true, scan: { kind: "FULL" } });
    } finally {
      resume.open();
    }
    expect(await first).toMatchObject({ ran: true, scan: { kind: "FULL", scannedObligations: 1 } });
    expect(await health(serviceId)).toMatchObject({ status: "HEALTHY" });
    expect(await runGlobalCompletenessTick(fixture)).toEqual({ ran: false, reason: "throttled" });
  });

  it("rejects a superseded success without releasing the takeover holder's lease", async () => {
    const { SDT_SERVICE_ID: serviceId } = deployment();
    const page = await seedSource(serviceId);
    const firstEntered = gate();
    const secondEntered = gate();
    const resumeFirst = gate();
    const resumeSecond = gate();
    const first = runGlobalCompletenessTick(deployment(serviceId, source(vi.fn(async (request: Request) => {
      firstEntered.open();
      await resumeFirst.ready;
      return page(request);
    }))));
    await firstEntered.ready;
    await expireLease(serviceId);
    const second = runGlobalCompletenessTick(deployment(serviceId, source(vi.fn(async (request: Request) => {
      secondEntered.open();
      await resumeSecond.ready;
      return page(request);
    }))));
    await secondEntered.ready;
    try {
      const successor = await lease(serviceId);
      resumeFirst.open();
      const skipped = await first;
      expect(skipped).toEqual({ ran: false, reason: "fence_rejected" });
      expect(scheduledLiveProjectionMaximumSuid(skipped.ran ? skipped.scan : undefined, null)).toBeNull();
      expect(await health(serviceId)).toBeNull();
      expect(await lease(serviceId)).toEqual(successor);
    } finally {
      resumeSecond.open();
    }
    expect(await second).toMatchObject({ ran: true, scan: { kind: "FULL", scannedObligations: 1 } });
    expect(await health(serviceId)).toMatchObject({ status: "HEALTHY" });
  });

  it("rejects success after lease expiry, even without a takeover", async () => {
    const { SDT_SERVICE_ID: serviceId } = deployment();
    const page = await seedSource(serviceId);
    const tags = source(vi.fn(async (request: Request) => {
      await expireLease(serviceId);
      return page(request);
    }));
    expect(await runGlobalCompletenessTick(deployment(serviceId, tags))).toEqual({ ran: false, reason: "fence_rejected" });
    expect(await health(serviceId)).toBeNull();
  });

  it.each([false, true])("rejects stale success after a detector failure (existing health row: %s)", async (existing) => {
    const { SDT_SERVICE_ID: serviceId } = deployment();
    const page = await seedSource(serviceId);
    const tags = source(vi.fn(async (request: Request) => {
      await scanner.recordDetectorFailure(serviceId, new Error("detector offline"), 1_000);
      return page(request);
    }));
    const scanner = new GlobalCompletenessReconciler(database, tags);
    if (existing) await healthy(serviceId, 1_000, "prior");
    const skipped = await runGlobalCompletenessTick(deployment(serviceId, tags));
    expect(skipped).toEqual({ ran: false, reason: "fence_rejected" });
    expect(await health(serviceId)).toMatchObject({
      status: "FAILED", last_error: "detector_failure:detector offline", last_full_scan_at: existing ? 1_000 : null,
    });
  });

  it("returns did-not-run on a failed publication, without a fallback health write", async () => {
    const fixture = deployment();
    const brokenWrite = {
      prepare(sql: string) {
        if (sql.includes(`INSERT INTO ${healthTable}`)) throw new Error("publication unavailable");
        return database.prepare(sql);
      },
    } as D1Database;
    expect(await runGlobalCompletenessTick({ ...fixture, D1: brokenWrite }))
      .toEqual({ ran: false, reason: "publication_failed" });
    expect(await health(fixture.SDT_SERVICE_ID)).toBeNull();
    expect(await lease(fixture.SDT_SERVICE_ID)).toMatchObject({ holder_token: null });
  });
});

describe("SDT-G164 conditional STALE health", () => {
  const nowMs = 10_000 + G44_HEALTH_STALE_AFTER_MS;

  it("ages the observed HEALTHY row without restamping its scanner version or frontier", async () => {
    const fixture = deployment();
    await healthy(fixture.SDT_SERVICE_ID, 1_000, "prior");
    const scanner = new GlobalCompletenessReconciler(database, fixture.TAG);
    expect(await scanner.coverage(fixture.SDT_SERVICE_ID, nowMs)).toMatchObject({
      kind: "BLOCK/UNSETTLED", frontierSuid: g32Suid(1), health: { status: "STALE", scannerVersion: "prior" },
    });
    expect(await health(fixture.SDT_SERVICE_ID)).toMatchObject({ status: "STALE", scanner_version: "prior" });
  });

  it.each(["BLOCK", "HEALTHY"] as const)("does not overwrite an intervening %s write", async (status) => {
    const fixture = deployment();
    const serviceId = fixture.SDT_SERVICE_ID;
    await healthy(serviceId, 1_000, "prior");
    const racingDatabase = {
      prepare(sql: string) {
        const statement = database.prepare(sql);
        if (!sql.includes("SET status = 'STALE'")) return statement;
        return {
          bind: (...values: unknown[]) => ({
            async run() {
              if (status === "HEALTHY") {
                await healthy(serviceId, nowMs, "new", g32Suid(2));
              } else {
                await database.prepare(`UPDATE ${healthTable} SET status = 'BLOCK', last_error = 'new gap' WHERE service_id = ?`)
                  .bind(serviceId).run();
              }
              return statement.bind(...values).run();
            },
          }),
        };
      },
    } as D1Database;
    const scanner = new GlobalCompletenessReconciler(racingDatabase, fixture.TAG);
    expect(await scanner.coverage(serviceId, nowMs)).toMatchObject({
      kind: "BLOCK/UNSETTLED", health: { status: "STALE", scannerVersion: "prior" },
    });
    expect(await health(serviceId)).toMatchObject(status === "HEALTHY"
      ? { status, last_full_scan_at: nowMs, scanner_version: "new" }
      : { status, last_full_scan_at: 1_000, last_error: "new gap" });
  });
});
