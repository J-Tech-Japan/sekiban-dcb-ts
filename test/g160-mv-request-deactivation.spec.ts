import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// @ts-expect-error Vite raw migration imports.
import g32Migration from "../migrations/d1/g32/0001_dcb_events.sql?raw";
// @ts-expect-error Vite raw migration imports.
import d1StatusMigration from "../migrations/d1/g32/0022_g150_projection_statuses.sql?raw";
// @ts-expect-error Vite raw migration imports.
import mv0001 from "../migrations/mv/0001_materialized_views.sql?raw";
// @ts-expect-error Vite raw migration imports.
import mv0002 from "../migrations/mv/0002_unsafe_window_materialized_views.sql?raw";
// @ts-expect-error Vite raw migration imports.
import mv0003 from "../migrations/mv/0003_checkpoint_ahead_hardening.sql?raw";
// @ts-expect-error Vite raw migration imports.
import mv0004 from "../migrations/mv/0004_unsafe_window_failure_findings.sql?raw";
// @ts-expect-error Vite raw migration imports.
import mv0005 from "../migrations/mv/0005_g31_wait_receipts.sql?raw";
// @ts-expect-error Vite raw migration imports.
import mv0006 from "../migrations/mv/0006_g31_wait_target_poison.sql?raw";
// @ts-expect-error Vite raw migration imports.
import mv0007 from "../migrations/mv/0007_g69_ordering_quarantine.sql?raw";
// @ts-expect-error Vite raw migration imports.
import mv0008 from "../migrations/mv/0008_g69_rebuild_verification.sql?raw";
// @ts-expect-error Vite raw migration imports.
import mv0009 from "../migrations/mv/0009_g69_rebuild_proof.sql?raw";
// @ts-expect-error Vite raw migration imports.
import mv0010 from "../migrations/mv/0010_g152_force_reverse_audit.sql?raw";

import { defineRowMaterializer, type MaterializedViewRowMaterializer } from "@sekiban/dcb-core";
import { SERIALIZED_PATHS } from "../packages/dcb-cloudflare/src/compose";
import { createCloudflareOnlyRuntimeWorker } from "../packages/dcb-runtime/src/cloudflare";
import { createD1StoreProvider } from "../packages/dcb-runtime/src/d1";
import { createRuntimeWorker } from "../packages/dcb-runtime/src/index";
import {
  MATERIALIZED_VIEW_ACTIONS_PREFIX,
  createMaterializedViewActionRegistry,
  handleMaterializedViewAction,
  type MaterializedViewActionDependencies,
  type MaterializedViewActionSource,
  type MaterializedViewRuntimeStatus,
} from "../packages/dcb-runtime/src/mv/MaterializedViewActions";
import { MaterializedViewCatchUpRuntime } from "../packages/dcb-runtime/src/mv/MaterializedViewCatchUp";
import type { ServiceIdentityProvider } from "../packages/dcb-runtime/src/service/ServiceIdentityProvider";
import { D1EventStore } from "../packages/dcb-runtime/src/store/D1EventStore";
import type { StoredEvent } from "../packages/dcb-runtime/src/store/types";
import { g32Message, g32Suid } from "./helpers/g32-fixtures";
import { applyG44D1Migration } from "./helpers/g44-d1-migration";

const TOKEN = "g160-operator-token";
const FIXED_NOW_MS = Date.UTC(2026, 11, 2, 0, 0, 0);
const ACTION = "request-deactivation";

type Worker = ExportedHandler<never>;
type ActionBody = { readonly result: unknown; readonly status: MaterializedViewRuntimeStatus | null };

function d1(): D1Database {
  const binding = (env as unknown as { D1?: D1Database }).D1;
  if (binding === undefined) throw new Error("D1 binding is required");
  return binding;
}

function mvDatabase(): D1Database {
  const binding = (env as unknown as { D1_MV?: D1Database }).D1_MV;
  if (binding === undefined) throw new Error("D1_MV binding is required");
  return binding;
}

function statements(database: D1Database, source: string): D1PreparedStatement[] {
  return source.replace(/^\s*--.*$/gm, "").split(";").map((value) => value.trim()).filter(Boolean).map((value) => database.prepare(value));
}

async function tableExists(database: D1Database, name: string): Promise<boolean> {
  const row = await database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").bind(name).first<{ name: string }>();
  return row !== null && row !== undefined;
}

function newService(prefix: string): string {
  return `${prefix}${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

function materializer(id: string, applied?: string[]): MaterializedViewRowMaterializer<StoredEvent> {
  return defineRowMaterializer<StoredEvent>({
    id,
    version: 1,
    indexDescriptors: [{ id: "event-id", valueType: "text", value: (_row, event) => event.eventId }],
    materialize: (event) => {
      applied?.push(event.eventId);
      return { rowUpserts: [{ rowKey: event.eventId, value: { eventId: event.eventId }, sourceSuid: event.suid }] };
    },
  });
}

async function record(service: string, seed: number): Promise<{ eventId: string; suid: string }> {
  const source = new D1EventStore(d1());
  await source.initialize();
  const message = g32Message({
    serviceId: service,
    tag: `g160:${service}`,
    eventId: `${service}-event-${seed}`,
    suid: g32Suid(seed),
    eventType: "G160FixtureEvent",
    enqueuedAt: 0,
  });
  expect((await source.recordDelivery(message, 0)).outcome).toBe("stored");
  return { eventId: message.eventId, suid: message.suid };
}

async function body<T = ActionBody>(response: Response): Promise<T> {
  return JSON.parse(await response.text()) as T;
}

// ---------------------------------------------------------------------------
// Test-local write-rejecting D1 boundary. Every SQL text reaching prepare()
// (and therefore every statement a later batch() can carry) is logged; a
// mutating statement throws before it reaches D1. exec() and dump() are
// rejected unconditionally and withSession() results are wrapped the same way.
// ---------------------------------------------------------------------------

const MUTATING_KEYWORD = /\b(INSERT|UPDATE|DELETE|REPLACE|UPSERT|CREATE|DROP|ALTER|VACUUM|REINDEX)\b/i;
const PRAGMA_ASSIGNMENT = /\bPRAGMA\s+[A-Za-z_][\w.]*\s*=/i;

function isMutating(sql: string): boolean {
  return MUTATING_KEYWORD.test(sql) || PRAGMA_ASSIGNMENT.test(sql);
}

class RejectedWrite extends Error {}

function writeRejectingD1<T extends object>(database: T, log: string[]): T {
  return new Proxy(database, {
    get(target, property) {
      if (property === "prepare") {
        return (sql: string) => {
          log.push(sql);
          if (isMutating(sql)) throw new RejectedWrite(`write rejected: ${sql}`);
          return (target as unknown as D1Database).prepare(sql);
        };
      }
      if (property === "exec") {
        return async (sql: string) => {
          log.push(sql);
          throw new RejectedWrite(`exec rejected: ${sql}`);
        };
      }
      if (property === "dump") {
        return async () => {
          log.push("<dump>");
          throw new RejectedWrite("dump rejected");
        };
      }
      if (property === "withSession") {
        return (...args: unknown[]) => writeRejectingD1(
          (target as unknown as { withSession: (...values: unknown[]) => object }).withSession(...args),
          log,
        );
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function dumpDatabase(database: D1Database): Promise<string> {
  const tables = await database.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all<{ name: string }>();
  const dump: Record<string, unknown[]> = {};
  for (const { name } of tables.results) {
    const columns = await database.prepare(`PRAGMA table_info("${name.replaceAll("\"", "\"\"")}")`).all<{ name: string }>();
    const order = columns.results.map((column) => `"${column.name.replaceAll("\"", "\"\"")}"`).join(", ");
    const rows = await database.prepare(`SELECT * FROM "${name.replaceAll("\"", "\"\"")}" ORDER BY ${order}`).all();
    dump[name] = rows.results;
  }
  return JSON.stringify(dump);
}

async function dumps(): Promise<{ mv: string; source: string }> {
  return { mv: await dumpDatabase(mvDatabase()), source: await dumpDatabase(d1()) };
}

// ---------------------------------------------------------------------------
// Direct handler harness: fixed clock on every call; raw bindings unless the
// caller passes a write-rejecting log for this one request.
// ---------------------------------------------------------------------------

function identity(service: string): ServiceIdentityProvider {
  const resolve = () => ({ serviceId: service, behavior: "deployment" as const });
  return { deployment: resolve, forRequest: resolve };
}

interface HandlerOptions {
  readonly method?: string;
  readonly query?: string;
  readonly body?: BodyInit;
  readonly authorization?: string | null;
  readonly operatorToken?: unknown;
  readonly viewId?: string;
  readonly action?: string;
  readonly writeLog?: string[];
  readonly createSource?: () => MaterializedViewActionSource;
  readonly spies?: { createSource: number; resolveServiceId: number; materializedViewDatabase: number };
}

async function handle(service: string, materializers: readonly MaterializedViewRowMaterializer<StoredEvent>[], options: HandlerOptions = {}): Promise<Response> {
  const viewId = options.viewId ?? materializers[0]!.id;
  const route = `${MATERIALIZED_VIEW_ACTIONS_PREFIX}/${encodeURIComponent(viewId)}/${options.action ?? ACTION}${options.query ?? ""}`;
  const headers: Record<string, string> = {};
  const authorization = options.authorization === undefined ? `Bearer ${TOKEN}` : options.authorization;
  if (authorization !== null) headers.authorization = authorization;
  const request = new Request(`https://g160.test${route}`, {
    method: options.method ?? "POST",
    headers,
    ...(options.body === undefined ? {} : { body: options.body }),
  });
  const log = options.writeLog;
  const spies = options.spies;
  const dependencies: MaterializedViewActionDependencies = {
    registry: createMaterializedViewActionRegistry(materializers as unknown as readonly MaterializedViewRowMaterializer[]),
    operatorToken: Object.hasOwn(options, "operatorToken") ? options.operatorToken : TOKEN,
    resolveServiceId: () => {
      if (spies !== undefined) spies.resolveServiceId += 1;
      return service;
    },
    createSource: () => {
      if (spies !== undefined) spies.createSource += 1;
      if (options.createSource !== undefined) return options.createSource();
      return new D1EventStore(log === undefined ? d1() : writeRejectingD1(d1(), log));
    },
    materializedViewDatabase: () => {
      if (spies !== undefined) spies.materializedViewDatabase += 1;
      return log === undefined ? mvDatabase() : writeRejectingD1(mvDatabase(), log);
    },
    nowMs: () => FIXED_NOW_MS,
  };
  return handleMaterializedViewAction(request, dependencies);
}

async function action(service: string, view: MaterializedViewRowMaterializer<StoredEvent>, name: string, payload?: string): Promise<Response> {
  return handle(service, [view], { action: name, method: name === "status" ? "GET" : "POST", ...(payload === undefined ? {} : { body: payload }) });
}

/** A started view: E1 applied through ensure-started; heartbeat row present. */
async function startedView(prefix: string): Promise<{ service: string; view: MaterializedViewRowMaterializer<StoredEvent>; first: { eventId: string; suid: string } }> {
  const service = newService(prefix);
  const view = materializer(`g160-view-${service}`);
  const first = await record(service, 1);
  const ensured = await action(service, view, "ensure-started");
  expect(ensured.status).toBe(200);
  return { service, view, first };
}

async function activeRows(service: string, viewId: string): Promise<unknown[]> {
  const result = await mvDatabase().prepare("SELECT * FROM mv_active_generations WHERE service_id = ? AND view_id = ?").bind(service, viewId).all();
  return result.results;
}

function liveEnv(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const trap = new Proxy({}, { get(): never { throw new Error("binding sentinel"); } });
  return {
    REPAIR_OPERATOR_TOKEN: TOKEN,
    D1: d1(),
    D1_MV: mvDatabase(),
    ALLOCATOR: trap,
    BOOTSTRAP: trap,
    JOURNAL: trap,
    TAG: trap,
    TAG_STATE: trap,
    ...overrides,
  };
}

describe("materialized-view request-deactivation (Workers-honest observable no-op)", () => {
  beforeAll(async () => {
    if (!(await tableExists(d1(), "dcb_events"))) await d1().batch(statements(d1(), g32Migration as string));
    await applyG44D1Migration(d1());
    if (!(await tableExists(d1(), "dcb_projection_statuses"))) await d1().batch(statements(d1(), d1StatusMigration as string));
    if (!(await tableExists(mvDatabase(), "mv_instances"))) {
      for (const migration of [mv0001, mv0002, mv0003, mv0004, mv0005, mv0006, mv0007, mv0008, mv0009, mv0010]) {
        await mvDatabase().batch(statements(mvDatabase(), migration as string));
      }
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("[0] write-rejecting proxy self-check rejects run, batch and exec writes and logs reads", async () => {
    const raw = mvDatabase();
    await raw.prepare("CREATE TABLE IF NOT EXISTS g160_scratch (id TEXT PRIMARY KEY, value TEXT NOT NULL)").run();
    await raw.prepare("INSERT OR REPLACE INTO g160_scratch (id, value) VALUES ('a', 'x')").run();
    const log: string[] = [];
    const guarded = writeRejectingD1(raw, log);
    expect(() => guarded.prepare("UPDATE g160_scratch SET value = value WHERE id = 'a'")).toThrow(RejectedWrite);
    await expect((async () => guarded.batch([guarded.prepare("INSERT INTO g160_scratch (id, value) VALUES ('b', 'y')")]))()).rejects.toThrow(RejectedWrite);
    await expect(guarded.exec("DELETE FROM g160_scratch")).rejects.toThrow(RejectedWrite);
    await expect(guarded.dump()).rejects.toThrow(RejectedWrite);
    const read = await guarded.prepare("SELECT value, updated_at_like FROM (SELECT value, 'created_at' AS updated_at_like FROM g160_scratch) WHERE value = ?").bind("x").first<{ value: string }>();
    expect(read?.value).toBe("x");
    expect(log.filter(isMutating)).toHaveLength(3);
    expect(log.filter((sql) => !isMutating(sql) && sql !== "<dump>")).toHaveLength(1);
    expect(isMutating("PRAGMA foreign_keys = ON")).toBe(true);
    expect(isMutating("SELECT updated_at, created_at FROM mv_instances")).toBe(false);
    expect(await raw.prepare("SELECT id FROM g160_scratch ORDER BY id").all()).toMatchObject({ results: [{ id: "a" }] });
  });

  it("[1] authenticates before view, identity, source, or D1_MV factories run", async () => {
    const service = newService("g160a");
    const view = materializer(`g160-view-${service}`);
    const spies = { createSource: 0, resolveServiceId: 0, materializedViewDatabase: 0 };
    for (const operatorToken of [undefined, "", "   "]) {
      const hidden = await handle(service, [view], { operatorToken, spies });
      expect(hidden.status).toBe(404);
      expect((await body<{ code: string }>(hidden)).code).toBe("operator_repair_route_not_found");
    }
    for (const authorization of [null, "Bearer wrong", `bearer ${TOKEN}`]) {
      const denied = await handle(service, [view], { authorization, spies });
      expect(denied.status).toBe(401);
      expect((await body<{ code: string }>(denied)).code).toBe("operator_auth_required");
    }
    expect(spies).toEqual({ createSource: 0, resolveServiceId: 0, materializedViewDatabase: 0 });
  });

  it("[2] routes only POST .../request-deactivation with an empty or {} body", async () => {
    const { service, view } = await startedView("g160r");
    const notFound = async (response: Response) => {
      expect(response.status).toBe(404);
      expect((await body<{ code: string }>(response)).code).toBe("materialized_view_action_not_found");
    };
    await notFound(await handle(service, [view], { viewId: "g160-unregistered-view" }));
    await notFound(await handle(service, [view], { method: "GET" }));
    await notFound(await handle(service, [view], { action: "deactivate" }));
    await notFound(await handle(service, [view], { action: "deactivate", body: "{}" }));
    await notFound(await handle(service, [view], { action: `${ACTION}/extra` }));
    const invalid: Array<HandlerOptions> = [
      { query: "?x=1" },
      { body: "{\"a\":1}" },
      { body: "{\"result\":null}" },
      { body: "[]" },
      { body: "null" },
      { body: "{}{}" },
      { body: `{}${" ".repeat(4_096)}` },
      { body: new Uint8Array([0x7b, 0xff, 0x7d]) },
    ];
    for (const options of invalid) {
      const response = await handle(service, [view], options);
      expect({ options: String(options.query ?? options.body), status: response.status }).toEqual({ options: String(options.query ?? options.body), status: 400 });
      expect((await body<{ code: string }>(response)).code).toBe("materialized_view_action_invalid_request");
    }
    for (const payload of [undefined, "", "{}", " {} "]) {
      const ok = await handle(service, [view], payload === undefined ? {} : { body: payload });
      expect(ok.status).toBe(200);
      expect((await body(ok)).result).toBeNull();
    }
  });

  it("[3a] writes nothing on either database boundary for an active view with a heartbeat row", async () => {
    const { service, view } = await startedView("g160w");
    const heartbeat = await d1().prepare("SELECT COUNT(*) AS n FROM dcb_projection_statuses WHERE service_id = ?").bind(service).first<{ n: number }>();
    expect(heartbeat?.n).toBeGreaterThan(0);
    const log: string[] = [];
    const response = await handle(service, [view], { writeLog: log });
    expect(response.status).toBe(200);
    const payload = await body(response);
    expect(payload.result).toBeNull();
    expect(payload.status?.started).toBe(true);
    expect(log.length).toBeGreaterThan(0);
    expect(log.filter(isMutating)).toEqual([]);
  });

  it("[3b] leaves every D1_MV and event-source table byte-identical", async () => {
    const { service, view } = await startedView("g160d");
    const before = await dumps();
    const response = await handle(service, [view]);
    expect(response.status).toBe(200);
    expect(await dumps()).toEqual(before);
  });

  it("[4] returns the same status a prior GET status reads at the same clock", async () => {
    const { service, view, first } = await startedView("g160s");
    const status = await action(service, view, "status");
    expect(status.status).toBe(200);
    const observed = await body<MaterializedViewRuntimeStatus>(status);
    const response = await handle(service, [view]);
    expect(response.status).toBe(200);
    const text = await response.clone().text();
    const payload = await body(response);
    expect(Object.keys(payload).sort()).toEqual(["result", "status"]);
    expect(payload.result).toBeNull();
    expect(payload.status).toEqual(observed);
    expect(payload.status).toMatchObject({
      started: true,
      generation: observed.generation,
      generationStatus: "active",
      switchKind: observed.switchKind,
      currentPosition: first.suid,
    });
    expect(text).not.toMatch(/stopped|deactivated|paused|releasedHandles/i);
  });

  it("[5] answers 200 for a not-started view without building it", async () => {
    const service = newService("g160n");
    const view = materializer(`g160-view-${service}`);
    await record(service, 1);
    const log: string[] = [];
    const response = await handle(service, [view], { writeLog: log });
    expect(response.status).toBe(200);
    const payload = await body(response);
    expect(payload.result).toBeNull();
    expect(payload.status?.started).toBe(false);
    expect(payload.status?.generation).toBeNull();
    expect(log.length).toBeGreaterThan(0);
    expect(log.filter(isMutating)).toEqual([]);
    const raw = await handle(service, [view]);
    expect(raw.status).toBe(200);
    expect(await activeRows(service, view.id)).toEqual([]);
    const instances = await mvDatabase().prepare("SELECT COUNT(*) AS n FROM mv_instances WHERE service_id = ? AND view_id = ?").bind(service, view.id).first<{ n: number }>();
    expect(instances?.n).toBe(0);
  });

  it("[6] is idempotent: two calls answer identical bodies and write nothing", async () => {
    const { service, view } = await startedView("g160i");
    const before = await dumps();
    const log: string[] = [];
    const firstCall = await handle(service, [view], { writeLog: log });
    const secondCall = await handle(service, [view]);
    expect([firstCall.status, secondCall.status]).toEqual([200, 200]);
    expect(await firstCall.text()).toBe(await secondCall.text());
    expect(log.filter(isMutating)).toEqual([]);
    expect(await dumps()).toEqual(before);
  });

  it("[7] the next refresh continues from the durable checkpoint and applies only new events", async () => {
    const service = newService("g160c");
    const applied: string[] = [];
    const view = materializer(`g160-view-${service}`, applied);
    const e1 = await record(service, 1);
    const e2 = await record(service, 2);
    const e3 = await record(service, 3);
    expect((await action(service, view, "ensure-started")).status).toBe(200);
    expect((await action(service, view, "refresh")).status).toBe(200);
    expect(applied).toEqual([e1.eventId, e2.eventId, e3.eventId]);
    const saved = await mvDatabase().prepare(
      "SELECT i.generation AS generation, i.last_suid AS lastSuid FROM mv_active_generations a JOIN mv_instances i ON i.service_id = a.service_id AND i.view_id = a.view_id AND i.generation = a.generation WHERE a.service_id = ? AND a.view_id = ?",
    ).bind(service, view.id).first<{ generation: number; lastSuid: string }>();
    expect(saved?.lastSuid).toBe(e3.suid);
    const savedLastSuid = saved!.lastSuid;

    expect((await handle(service, [view])).status).toBe(200);
    const e4 = await record(service, 4);
    const e5 = await record(service, 5);

    // Calls are attributed to followGeneration by wrapping it (pinned against
    // its base shape: one head probe with "" then the traversal from the
    // instance checkpoint). Reads outside it are status observation.
    const prototype = MaterializedViewCatchUpRuntime.prototype as unknown as {
      followGeneration: (...args: unknown[]) => Promise<unknown>;
    };
    const original = prototype.followGeneration;
    let inFollow = 0;
    vi.spyOn(prototype, "followGeneration").mockImplementation(async function (this: unknown, ...args: unknown[]) {
      inFollow += 1;
      try {
        return await original.apply(this, args);
      } finally {
        inFollow -= 1;
      }
    });
    const traversal: string[] = [];
    applied.length = 0;
    const refreshed = await handle(service, [view], {
      action: "refresh",
      createSource: () => {
        const source = new D1EventStore(d1());
        const read = source.readAllEvents.bind(source);
        vi.spyOn(source, "readAllEvents").mockImplementation(async (serviceId: string, since: string) => {
          if (inFollow > 0) traversal.push(since);
          return read(serviceId, since);
        });
        return source;
      },
    });
    // A failed refresh is a kill by itself; assert it before the cursor oracle.
    expect(refreshed.status).toBe(200);
    expect(traversal.length).toBeGreaterThanOrEqual(2);
    expect(traversal[0]).toBe("");
    expect(traversal.slice(1).filter((since) => since === "")).toEqual([]);
    expect(traversal.filter((since) => since === savedLastSuid).length).toBeGreaterThanOrEqual(1);
    expect(applied).toEqual([e4.eventId, e5.eventId]);
    const status = (await body(refreshed)).status;
    expect(status?.generation).toBe(saved!.generation);
    expect(status?.currentPosition).toBe(e5.suid);
    const after = await mvDatabase().prepare(
      "SELECT generation FROM mv_active_generations WHERE service_id = ? AND view_id = ?",
    ).bind(service, view.id).first<{ generation: number }>();
    expect(after?.generation).toBe(saved!.generation);
    const ensured = await action(service, view, "ensure-started");
    expect(ensured.status).toBe(200);
    expect((await body(ensured)).result).toBeNull();
  });

  for (const composition of ["ordinary", "cloudflare"] as const) {
    it(`[8] ${composition}: the composition serves the route with no wiring change`, async () => {
      const service = newService(composition === "ordinary" ? "g160o" : "g160f");
      const view = materializer(`g160-view-${service}`);
      await record(service, 1);
      const actions = [view] as unknown as readonly MaterializedViewRowMaterializer[];
      const target = (composition === "ordinary"
        ? createRuntimeWorker({ storeProvider: createD1StoreProvider(), serviceIdentityProvider: identity(service), materializedViewActions: actions })
        : createCloudflareOnlyRuntimeWorker({ serviceIdentityProvider: identity(service), materializedViewActions: actions })) as unknown as Worker;
      const call = (method: string, name: string, authorization: string | null = `Bearer ${TOKEN}`) => target.fetch!(new Request(
        `https://g160.test${MATERIALIZED_VIEW_ACTIONS_PREFIX}/${encodeURIComponent(view.id)}/${name}`,
        { method, headers: authorization === null ? {} : { authorization } },
      ) as never, liveEnv() as never, createExecutionContext());
      expect((await call("POST", ACTION, null)).status).toBe(401);
      const notStarted = await call("POST", ACTION);
      expect(notStarted.status).toBe(200);
      expect((await body(notStarted)).status?.started).toBe(false);
      expect((await call("POST", "ensure-started")).status).toBe(200);
      const started = await call("POST", ACTION);
      expect(started.status).toBe(200);
      const payload = await body(started);
      expect(payload.result).toBeNull();
      expect(payload.status?.started).toBe(true);
      expect((await call("POST", "deactivate")).status).toBe(404);
      expect((await call("GET", ACTION)).status).toBe(404);
      expect(SERIALIZED_PATHS).toHaveLength(7);
      expect(SERIALIZED_PATHS.some((route) => route.startsWith(MATERIALIZED_VIEW_ACTIONS_PREFIX))).toBe(false);
    });
  }

  it("[9] answers status: null (not 501) when the capability is missing or the status read throws", async () => {
    const { service, view } = await startedView("g160g");
    const missing = await handle(service, [view], {
      createSource: () => {
        const inner = new D1EventStore(d1());
        return {
          initialize: () => inner.initialize(),
          readAllEvents: (serviceId: string, since: string) => inner.readAllEvents(serviceId, since),
        } as unknown as MaterializedViewActionSource;
      },
    });
    expect(missing.status).toBe(200);
    expect(await body(missing)).toEqual({ result: null, status: null });

    const throwing = await handle(service, [view], {
      createSource: () => {
        const inner = new D1EventStore(d1());
        vi.spyOn(inner, "readProjectionStatusHeartbeat").mockRejectedValue(new Error("secret-status-failure"));
        return inner;
      },
    });
    expect(throwing.status).toBe(200);
    const text = await throwing.text();
    expect(text).not.toContain("secret");
    expect(JSON.parse(text)).toEqual({ result: null, status: null });

    const unavailable = await handle(service, [view], { createSource: () => { throw new Error("secret-source"); } });
    expect(unavailable.status).toBe(503);
    expect((await body<{ code: string }>(unavailable)).code).toBe("materialized_view_action_unavailable");
  });
});
