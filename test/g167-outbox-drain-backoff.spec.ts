import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { DownstreamOutboxMessage } from "../packages/dcb-runtime/src/downstream/types";
import { scopeIdFor } from "../packages/dcb-runtime/src/scope/ScopeName";
import { TEST_SERVICE_ID_HEADER } from "../packages/dcb-runtime/src/service/ServiceIdentityProvider";
import { G32_FIXTURE_TIMESTAMP, g32EventId, g32Suid } from "./helpers/g32-fixtures";

interface Scope {
  readonly serviceId: string;
  readonly tag: string;
}

interface TagEnv {
  AUTO_DRAIN_OUTBOX?: string;
  DOMAIN_DELIVERY_CLASS?: string;
  DIRECT_DOORBELL?: string;
  DIRECT_DOORBELL_ALLOWED_VIEWS?: string;
  DIRECT_DOORBELL_DEGRADATION?: string;
  DOWNSTREAM_DOORBELL?: { deliver(message: DownstreamOutboxMessage): Promise<unknown> };
  DOWNSTREAM_QUEUE?: Queue<DownstreamOutboxMessage>;
  D1?: D1Database;
}

interface TagRuntime {
  env: TagEnv;
  ctx: { waitUntil(promise: Promise<unknown>): void };
  startAutoDrainBeforeResponse(
    tag: string,
    serviceId: string,
    domainDeliveryClass: string | undefined,
    preclaimedRows: readonly DownstreamOutboxMessage[] | undefined,
    skipDirect: boolean,
  ): void;
  rearmScheduler(txn: DurableObjectTransaction): Promise<void>;
}

interface ObligationRow {
  readonly eventId: string;
  readonly status: string;
  readonly attemptCount: number;
  readonly nextAttemptAt: number;
  readonly enqueuedAt: number | null;
  readonly lastError: string | null;
}

const ON_TIME_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000] as const;

function scope(): Scope {
  return { serviceId: `g167-${crypto.randomUUID()}`, tag: "room:g167" };
}

function tagStub(value: Scope): DurableObjectStub {
  const namespace = (env as unknown as { readonly TAG: DurableObjectNamespace }).TAG;
  return namespace.get(scopeIdFor(namespace, { serviceId: value.serviceId, doClass: "tag", identity: value.tag }));
}

function candidate(value: Scope, suffix: string) {
  return {
    eventId: g32EventId(`g167-${suffix}`),
    suid: g32Suid(`g167-${suffix}`),
    payload: JSON.stringify({ name: "g167", suffix }),
    eventTags: [value.tag],
    allocatorLineageId: "g167-lineage",
    eventType: "G167Fixture",
    provenance: "g32",
    timestamp: G32_FIXTURE_TIMESTAMP,
  };
}

async function post(value: Scope, path: string, body: unknown): Promise<Response> {
  return SELF.fetch(
    `https://tag.test/tags/${encodeURIComponent(value.serviceId)}/${encodeURIComponent(value.tag)}${path}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", [TEST_SERVICE_ID_HEADER]: value.serviceId },
      body: JSON.stringify(body),
    },
  );
}

async function append(value: Scope, suffix: string): Promise<Response> {
  return post(value, "/append", {
    attemptId: `g167-attempt-${suffix}`,
    epoch: 0,
    candidates: [candidate(value, suffix)],
  });
}

async function obligations(value: Scope): Promise<ObligationRow[]> {
  return runInDurableObject(tagStub(value), (_instance, state) => state.storage.sql.exec<{
    [key: string]: SqlStorageValue;
    event_id: string;
    status: string;
    attempt_count: number;
    next_attempt_at: number;
    enqueued_at: number | null;
    last_error: string | null;
  }>(`
    SELECT event_id, status, attempt_count, next_attempt_at, enqueued_at, last_error
    FROM tag_outbox_obligation
    ORDER BY obligation_sequence
  `).toArray().map((row) => ({
    eventId: row.event_id,
    status: row.status,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
    enqueuedAt: row.enqueued_at,
    lastError: row.last_error,
  })));
}

function snapshotEnv(runtime: TagEnv): TagEnv {
  return {
    AUTO_DRAIN_OUTBOX: runtime.AUTO_DRAIN_OUTBOX,
    DOMAIN_DELIVERY_CLASS: runtime.DOMAIN_DELIVERY_CLASS,
    DIRECT_DOORBELL: runtime.DIRECT_DOORBELL,
    DIRECT_DOORBELL_ALLOWED_VIEWS: runtime.DIRECT_DOORBELL_ALLOWED_VIEWS,
    DIRECT_DOORBELL_DEGRADATION: runtime.DIRECT_DOORBELL_DEGRADATION,
    DOWNSTREAM_DOORBELL: runtime.DOWNSTREAM_DOORBELL,
    DOWNSTREAM_QUEUE: runtime.DOWNSTREAM_QUEUE,
    D1: runtime.D1,
  };
}

function restoreEnv(runtime: TagEnv, saved: TagEnv): void {
  runtime.AUTO_DRAIN_OUTBOX = saved.AUTO_DRAIN_OUTBOX;
  runtime.DOMAIN_DELIVERY_CLASS = saved.DOMAIN_DELIVERY_CLASS;
  runtime.DIRECT_DOORBELL = saved.DIRECT_DOORBELL;
  runtime.DIRECT_DOORBELL_ALLOWED_VIEWS = saved.DIRECT_DOORBELL_ALLOWED_VIEWS;
  runtime.DIRECT_DOORBELL_DEGRADATION = saved.DIRECT_DOORBELL_DEGRADATION;
  runtime.DOWNSTREAM_DOORBELL = saved.DOWNSTREAM_DOORBELL;
  runtime.DOWNSTREAM_QUEUE = saved.DOWNSTREAM_QUEUE;
  runtime.D1 = saved.D1;
}

async function withEnv(value: Scope, apply: (env: TagEnv) => void, fn: () => Promise<void>): Promise<void> {
  let saved: TagEnv | undefined;
  await runInDurableObject(tagStub(value), (instance) => {
    const runtime = instance as unknown as TagRuntime;
    saved = snapshotEnv(runtime.env);
    apply(runtime.env);
  });
  try {
    await fn();
  } finally {
    await runInDurableObject(tagStub(value), (instance) => {
      restoreEnv((instance as unknown as TagRuntime).env, saved!);
    });
  }
}

function installTransports(
  runtime: TagEnv,
  delivered: string[],
  sent: string[],
  send: (row: DownstreamOutboxMessage) => Promise<void> = async (row) => {
    sent.push(row.eventId);
  },
): void {
  runtime.AUTO_DRAIN_OUTBOX = "true";
  runtime.DOMAIN_DELIVERY_CLASS = "immediate-preferred";
  runtime.DIRECT_DOORBELL = "true";
  runtime.DIRECT_DOORBELL_ALLOWED_VIEWS = "ReservationProjector";
  runtime.DIRECT_DOORBELL_DEGRADATION = "queued-degraded";
  runtime.DOWNSTREAM_DOORBELL = {
    deliver: async (row) => {
      delivered.push(row.eventId);
      return { correlationId: "g167" };
    },
  };
  runtime.DOWNSTREAM_QUEUE = { send } as unknown as Queue<DownstreamOutboxMessage>;
}

async function waitForSend(label: string, sent: readonly string[], eventId: string): Promise<void> {
  const deadline = Date.now() + 400;
  while (!sent.includes(eventId)) {
    if (Date.now() >= deadline) throw new Error(`${label}: ${eventId} was not sent within 400ms`);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

function syntheticRow(eventId: string): DownstreamOutboxMessage {
  return {
    version: 1,
    serviceId: "g167-synthetic",
    allocatorLineageId: "g167-lineage",
    tag: "room:g167",
    attemptId: "g167-synthetic-attempt",
    eventId,
    suid: g32Suid(eventId),
    payload: "{}",
    timestamp: G32_FIXTURE_TIMESTAMP,
    causationId: null,
    correlationId: null,
    executedUser: null,
    eventTags: ["room:g167"],
    eventType: "G167Fixture",
    provenance: "g32",
    enqueuedAt: 1,
    completeness: {
      canonicalBytesBase64: "",
      eventDigest: "g167",
      declaredTagSet: ["room:g167"],
      localCommittedMembership: [],
      obligationSequence: 1,
    },
  };
}

describe("SDT-G167 outbox drain backoff", () => {
  it("reclaims on the on-time 1/2/4/8/16/32/60s schedule without counting claims", async () => {
    const value = scope();
    expect((await append(value, "schedule")).status).toBe(201);
    const t0 = Date.now() + 60_000;
    await runInDurableObject(tagStub(value), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE tag_outbox_obligation SET next_attempt_at = ?, enqueued_at = NULL, attempt_count = 0, last_error = NULL",
        t0,
      );
    });

    let now = t0;
    for (const delay of ON_TIME_DELAYS_MS) {
      const pending = await post(value, "/outbox/pending", { nowMs: now });
      expect(pending.status).toBe(200);
      const body = await pending.json<{ rows: Array<{ enqueuedAt: number }> }>();
      expect(body.rows).toHaveLength(1);
      expect(body.rows[0]?.enqueuedAt).toBe(t0);
      expect(await obligations(value)).toEqual([expect.objectContaining({
        status: "pending",
        attemptCount: 0,
        enqueuedAt: t0,
        nextAttemptAt: now + delay,
        lastError: null,
      })]);

      const early = await post(value, "/outbox/pending", { nowMs: now + delay - 1 });
      expect(early.status).toBe(200);
      await expect(early.json()).resolves.toEqual({ rows: [] });
      expect((await obligations(value))[0]?.nextAttemptAt).toBe(now + delay);
      now += delay;
    }
  });

  it("lets a forced operator claim bypass a future due time and still applies the age delay", async () => {
    const value = scope();
    expect((await append(value, "force")).status).toBe(201);
    const t0 = Date.now() + 60_000;
    await runInDurableObject(tagStub(value), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE tag_outbox_obligation SET next_attempt_at = ?, enqueued_at = ?, attempt_count = 0, last_error = NULL",
        t0 + 60_000,
        t0,
      );
    });
    const quiet = await post(value, "/outbox/pending", { nowMs: t0 + 10 });
    expect(quiet.status).toBe(200);
    await expect(quiet.json()).resolves.toEqual({ rows: [] });
    expect((await obligations(value))[0]).toMatchObject({ attemptCount: 0, nextAttemptAt: t0 + 60_000, enqueuedAt: t0 });

    const forced = await post(value, "/outbox/pending", { nowMs: t0 + 10, force: true });
    expect(forced.status).toBe(200);
    const body = await forced.json<{ rows: unknown[] }>();
    expect(body.rows).toHaveLength(1);
    expect((await obligations(value))[0]).toMatchObject({
      status: "pending",
      attemptCount: 0,
      enqueuedAt: t0,
      nextAttemptAt: t0 + 10 + 1_010,
      lastError: null,
    });
  });

  it("sends only the new due row when backed-off rows share an append on the doorbell path", async () => {
    const value = scope();
    expect((await append(value, "backed-1")).status).toBe(201);
    expect((await append(value, "backed-2")).status).toBe(201);
    const heldUntil = Date.now() + 120_000;
    await runInDurableObject(tagStub(value), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE tag_outbox_obligation SET enqueued_at = ?, next_attempt_at = ?, attempt_count = 4, last_error = NULL",
        heldUntil - 120_000,
        heldUntil,
      );
    });
    const delivered: string[] = [];
    const sent: string[] = [];
    await withEnv(value, (tagEnv) => installTransports(tagEnv, delivered, sent), async () => {
      const response = await append(value, "fresh-3");
      expect(response.status).toBe(201);
      const freshId = candidate(value, "fresh-3").eventId;
      expect(delivered).toEqual([freshId]);
      await waitForSend("doorbell append", sent, freshId);
      expect(sent).toEqual([freshId]);
      const rows = await obligations(value);
      const backed = rows.filter((row) => row.eventId !== freshId);
      expect(backed).toHaveLength(2);
      expect(backed.every((row) => row.nextAttemptAt === heldUntil && row.attemptCount === 4)).toBe(true);
    });
  });

  it("hands an admission-claimed due row to the queue when the doorbell is absent", async () => {
    const value = scope();
    expect((await append(value, "admitted-1")).status).toBe(201);
    const heldUntil = Date.now() + 120_000;
    await runInDurableObject(tagStub(value), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE tag_outbox_obligation SET enqueued_at = ?, next_attempt_at = ?, attempt_count = 0, last_error = NULL",
        heldUntil - 120_000,
        heldUntil,
      );
      state.storage.sql.exec(`
        INSERT INTO tag_source_partition_registration
          (service_id, partition_tag, last_obligation_sequence, status, next_attempt_at, attempt_count, last_error)
        VALUES (?, ?, 1, 'registered', NULL, 0, NULL)
        ON CONFLICT (service_id, partition_tag) DO UPDATE SET
          status = 'registered', next_attempt_at = NULL, last_error = NULL
      `, value.serviceId, value.tag);
    });
    const sent: string[] = [];
    await withEnv(value, (tagEnv) => {
      tagEnv.AUTO_DRAIN_OUTBOX = "true";
      tagEnv.DOMAIN_DELIVERY_CLASS = "queued";
      tagEnv.DIRECT_DOORBELL = "false";
      tagEnv.DOWNSTREAM_DOORBELL = undefined;
      tagEnv.DOWNSTREAM_QUEUE = {
        send: async (row: DownstreamOutboxMessage) => {
          sent.push(row.eventId);
        },
      } as unknown as Queue<DownstreamOutboxMessage>;
      tagEnv.D1 = {
        prepare() {
          throw new Error("g167 admission store down");
        },
      } as unknown as D1Database;
    }, async () => {
      const response = await append(value, "admitted-2");
      expect(response.status, await response.clone().text()).toBe(201);
      expect(response.headers.get("x-sdt-global-admission")).toBe("not-admitted");
      const freshId = candidate(value, "admitted-2").eventId;
      await waitForSend("admission handoff", sent, freshId);
      expect(sent).toEqual([freshId]);
      const old = (await obligations(value)).find((row) => row.eventId === candidate(value, "admitted-1").eventId);
      expect(old).toMatchObject({ nextAttemptAt: heldUntil, attemptCount: 0 });
    });
  });

  it("hands claimed rows to the queue when pendingOutbox finishes after the G65 budget", async () => {
    const value = scope();
    expect((await append(value, "late-claim-seed")).status).toBe(201);
    const heldUntil = Date.now() + 120_000;
    await runInDurableObject(tagStub(value), (instance, state) => {
      state.storage.sql.exec(
        "UPDATE tag_outbox_obligation SET enqueued_at = ?, next_attempt_at = ?, attempt_count = 0, last_error = NULL",
        heldUntil - 120_000,
        heldUntil,
      );
      state.storage.sql.exec(`
        INSERT INTO tag_source_partition_registration
          (service_id, partition_tag, last_obligation_sequence, status, next_attempt_at, attempt_count, last_error)
        VALUES (?, ?, 1, 'registered', NULL, 0, NULL)
        ON CONFLICT (service_id, partition_tag) DO UPDATE SET
          status = 'registered', next_attempt_at = NULL, last_error = NULL
      `, value.serviceId, value.tag);
      const runtime = instance as unknown as TagRuntime & {
        pendingOutbox(
          tag: string,
          serviceId: string,
          options?: { nowMs?: number; force?: boolean },
        ): Promise<Response>;
      };
      const original = runtime.pendingOutbox.bind(runtime);
      runtime.pendingOutbox = async (tag, serviceId, options) => {
        await new Promise((resolve) => setTimeout(resolve, 350));
        return original(tag, serviceId, options);
      };
    });
    const sent: string[] = [];
    await withEnv(value, (tagEnv) => {
      tagEnv.AUTO_DRAIN_OUTBOX = "true";
      tagEnv.DOMAIN_DELIVERY_CLASS = "queued";
      tagEnv.DIRECT_DOORBELL = "false";
      tagEnv.DOWNSTREAM_DOORBELL = undefined;
      tagEnv.DOWNSTREAM_QUEUE = {
        send: async (row: DownstreamOutboxMessage) => {
          sent.push(row.eventId);
        },
      } as unknown as Queue<DownstreamOutboxMessage>;
      tagEnv.D1 = {
        prepare() {
          throw new Error("g167 late-claim admission store down");
        },
      } as unknown as D1Database;
    }, async () => {
      const startedAt = Date.now();
      const response = await append(value, "late-claim");
      expect(response.status, await response.clone().text()).toBe(201);
      expect(response.headers.get("x-sdt-global-admission")).toBe("unknown");
      const freshId = candidate(value, "late-claim").eventId;
      await waitForSend("late-claim handoff", sent, freshId);
      expect(sent).toEqual([freshId]);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      const old = (await obligations(value)).find(
        (row) => row.eventId === candidate(value, "late-claim-seed").eventId,
      );
      expect(old).toMatchObject({ nextAttemptAt: heldUntil, attemptCount: 0 });
    });
  });

  it("attempts the doorbell for rows claimed without a prior direct delivery", async () => {
    const value = scope();
    expect((await append(value, "skip-direct")).status).toBe(201);
    const delivered: string[] = [];
    const sent: string[] = [];
    await runInDurableObject(tagStub(value), async (instance) => {
      const runtime = instance as unknown as TagRuntime;
      const saved = snapshotEnv(runtime.env);
      installTransports(runtime.env, delivered, sent);
      const waits: Promise<unknown>[] = [];
      const originalWaitUntil = runtime.ctx.waitUntil.bind(runtime.ctx);
      runtime.ctx.waitUntil = (promise) => {
        waits.push(promise);
        originalWaitUntil(promise);
      };
      try {
        const claimed = syntheticRow("g167-admission-only");
        runtime.startAutoDrainBeforeResponse(value.tag, value.serviceId, undefined, [claimed], false);
        await Promise.all(waits);
        expect(delivered).toEqual(["g167-admission-only"]);
        expect(sent).toEqual(["g167-admission-only"]);
        delivered.length = 0;
        sent.length = 0;
        waits.length = 0;
        const directClaimed = syntheticRow("g167-direct-already");
        runtime.startAutoDrainBeforeResponse(value.tag, value.serviceId, undefined, [directClaimed], true);
        await Promise.all(waits);
        expect(delivered).toEqual([]);
        expect(sent).toEqual(["g167-direct-already"]);
      } finally {
        runtime.ctx.waitUntil = originalWaitUntil;
        restoreEnv(runtime.env, saved);
      }
    });
  });

  it("records one failure after three successful claims", async () => {
    const value = scope();
    expect((await append(value, "claims-then-fail")).status).toBe(201);
    const t0 = Date.now() + 60_000;
    await runInDurableObject(tagStub(value), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE tag_outbox_obligation SET next_attempt_at = ?, enqueued_at = NULL, attempt_count = 0, last_error = NULL",
        t0,
      );
    });
    for (const now of [t0, t0 + 1_000, t0 + 3_000]) {
      const pending = await post(value, "/outbox/pending", { nowMs: now });
      expect(pending.status).toBe(200);
      await expect(pending.json<{ rows: unknown[] }>()).resolves.toMatchObject({ rows: { length: 1 } });
    }
    expect((await obligations(value))[0]).toMatchObject({ attemptCount: 0, lastError: null, status: "pending" });

    await withEnv(value, (tagEnv) => {
      tagEnv.AUTO_DRAIN_OUTBOX = "true";
      tagEnv.DOWNSTREAM_QUEUE = {
        send: async () => {
          throw new Error("g167 sink down");
        },
      } as unknown as Queue<DownstreamOutboxMessage>;
    }, async () => {
      await runInDurableObject(tagStub(value), async (_instance, state) => {
        state.storage.sql.exec("UPDATE tag_outbox_obligation SET next_attempt_at = 1 WHERE status = 'pending'");
        await state.storage.setAlarm(Date.now() + 60_000);
      });
      const before = Date.now();
      expect(await runDurableObjectAlarm(tagStub(value))).toBe(true);
      const after = Date.now();
      const row = (await obligations(value))[0];
      expect(row).toMatchObject({ status: "pending", attemptCount: 1 });
      expect(row?.lastError).toContain("g167 sink down");
      expect(row!.nextAttemptAt).toBeGreaterThanOrEqual(before + 1_000);
      expect(row!.nextAttemptAt).toBeLessThanOrEqual(after + 1_000);
    });
  });

  it("resets a legacy null last_error to failure count 1 and poisons on the third throw", async () => {
    const value = scope();
    expect((await append(value, "legacy")).status).toBe(201);
    await runInDurableObject(tagStub(value), async (_instance, state) => {
      state.storage.sql.exec(`
        UPDATE tag_outbox_obligation
        SET attempt_count = 50, last_error = NULL, enqueued_at = 1, next_attempt_at = 1
      `);
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    await withEnv(value, (tagEnv) => {
      tagEnv.AUTO_DRAIN_OUTBOX = "true";
      tagEnv.DOWNSTREAM_QUEUE = {
        send: async () => {
          throw new Error("g167 legacy sink");
        },
      } as unknown as Queue<DownstreamOutboxMessage>;
    }, async () => {
      const before = Date.now();
      expect(await runDurableObjectAlarm(tagStub(value))).toBe(true);
      const after = Date.now();
      const first = (await obligations(value))[0];
      expect(first).toMatchObject({ status: "pending", attemptCount: 1, enqueuedAt: 1 });
      expect(first!.nextAttemptAt).toBeGreaterThanOrEqual(before + 1_000);
      expect(first!.nextAttemptAt).toBeLessThanOrEqual(after + 1_000);

      for (const expected of [2, 3] as const) {
        await runInDurableObject(tagStub(value), async (_instance, state) => {
          state.storage.sql.exec("UPDATE tag_outbox_obligation SET next_attempt_at = 1 WHERE status = 'pending'");
          await state.storage.setAlarm(Date.now() + 60_000);
        });
        expect(await runDurableObjectAlarm(tagStub(value))).toBe(true);
        const row = (await obligations(value))[0];
        expect(row?.attemptCount).toBe(expected);
        expect(row?.status).toBe(expected === 3 ? "poison" : "pending");
      }
    });
  });

  it("keeps pending outbox dues out of the alarm unless auto-drain is exactly true", async () => {
    const value = scope();
    expect((await append(value, "alarm-gate")).status).toBe(201);
    const due = Date.now() + 60_000;
    await runInDurableObject(tagStub(value), (_instance, state) => {
      state.storage.sql.exec("UPDATE tag_outbox_obligation SET next_attempt_at = ? WHERE status = 'pending'", due);
      state.storage.sql.exec(`
        UPDATE tag_source_partition_registration
        SET status = 'registered', next_attempt_at = NULL, attempt_count = 0
      `);
    });
    let saved: TagEnv | undefined;
    await runInDurableObject(tagStub(value), (instance) => {
      saved = snapshotEnv((instance as unknown as TagRuntime).env);
    });
    try {
      for (const mode of [undefined, "false", "TRUE"] as const) {
        const dueAt = await runInDurableObject(tagStub(value), async (instance, state) => {
          const tagRuntime = instance as unknown as TagRuntime;
          if (mode === undefined) delete tagRuntime.env.AUTO_DRAIN_OUTBOX;
          else tagRuntime.env.AUTO_DRAIN_OUTBOX = mode;
          return state.storage.transaction(async (txn) => {
            await tagRuntime.rearmScheduler(txn);
            return state.storage.getAlarm();
          });
        });
        expect(dueAt, `mode ${String(mode)}`).toBeNull();
      }
      const armed = await runInDurableObject(tagStub(value), async (instance, state) => {
        const tagRuntime = instance as unknown as TagRuntime;
        tagRuntime.env.AUTO_DRAIN_OUTBOX = "true";
        // #348: outbox dues arm only with usable transport; give Queue so this
        // G162 drain-on pin still exercises the auto-drain half of the gate.
        tagRuntime.env.DOWNSTREAM_QUEUE = { send: async () => undefined } as unknown as Queue<DownstreamOutboxMessage>;
        return state.storage.transaction(async (txn) => {
          await tagRuntime.rearmScheduler(txn);
          return state.storage.getAlarm();
        });
      });
      expect(armed).toBe(due);
    } finally {
      await runInDurableObject(tagStub(value), (instance) => {
        restoreEnv((instance as unknown as TagRuntime).env, saved!);
      });
    }
  });
});
