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
  rearmScheduler(txn: DurableObjectTransaction): Promise<void>;
}

interface ObligationRow {
  readonly eventId: string;
  readonly status: string;
  readonly attemptCount: number;
  readonly nextAttemptAt: number;
  readonly enqueuedAt: number | null;
}

function scope(): Scope {
  return { serviceId: `g172-${crypto.randomUUID()}`, tag: "room:g172" };
}

function tagStub(value: Scope): DurableObjectStub {
  const namespace = (env as unknown as { readonly TAG: DurableObjectNamespace }).TAG;
  return namespace.get(scopeIdFor(namespace, { serviceId: value.serviceId, doClass: "tag", identity: value.tag }));
}

function candidate(value: Scope, suffix: string) {
  return {
    eventId: g32EventId(`g172-${suffix}`),
    suid: g32Suid(`g172-${suffix}`),
    payload: JSON.stringify({ name: "g172", suffix }),
    eventTags: [value.tag],
    allocatorLineageId: "g172-lineage",
    eventType: "G172Fixture",
    provenance: "g32",
    timestamp: G32_FIXTURE_TIMESTAMP,
  };
}

async function append(value: Scope, suffix: string): Promise<Response> {
  return SELF.fetch(
    `https://tag.test/tags/${encodeURIComponent(value.serviceId)}/${encodeURIComponent(value.tag)}/append`,
    {
      method: "POST",
      headers: { "content-type": "application/json", [TEST_SERVICE_ID_HEADER]: value.serviceId },
      body: JSON.stringify({
        attemptId: `g172-attempt-${suffix}`,
        epoch: 0,
        candidates: [candidate(value, suffix)],
      }),
    },
  );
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

async function obligations(value: Scope): Promise<ObligationRow[]> {
  return runInDurableObject(tagStub(value), (_instance, state) => state.storage.sql.exec<{
    event_id: string;
    status: string;
    attempt_count: number;
    next_attempt_at: number;
    enqueued_at: number | null;
  }>(`
    SELECT event_id, status, attempt_count, next_attempt_at, enqueued_at
    FROM tag_outbox_obligation
    ORDER BY obligation_sequence
  `).toArray().map((row) => ({
    eventId: row.event_id,
    status: row.status,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
    enqueuedAt: row.enqueued_at,
  })));
}

async function seedPastDue(value: Scope, suffix: string): Promise<string> {
  expect((await append(value, suffix)).status).toBe(201);
  const rows = await obligations(value);
  const eventId = rows[0]!.eventId;
  await runInDurableObject(tagStub(value), async (_instance, state) => {
    state.storage.sql.exec(`
      UPDATE tag_outbox_obligation
      SET next_attempt_at = 1, enqueued_at = NULL, attempt_count = 0, last_error = NULL
      WHERE status = 'pending'
    `);
    state.storage.sql.exec(`
      UPDATE tag_source_partition_registration
      SET status = 'registered', next_attempt_at = NULL, attempt_count = 0
    `);
    await state.storage.setAlarm(Date.now() + 60_000);
  });
  return eventId;
}

describe("g172 AUTO_DRAIN Queue-bound doorbell fail-fast does not hot-rearm", () => {
  it("claims and Queue-sends when doorbell preflight fails but Queue is bound", async () => {
    const value = scope();
    const eventId = await seedPastDue(value, "preflight-fail");
    const sent: string[] = [];
    let saved: TagEnv | undefined;
    await runInDurableObject(tagStub(value), (instance) => {
      const runtime = instance as unknown as TagRuntime;
      saved = snapshotEnv(runtime.env);
      runtime.env.AUTO_DRAIN_OUTBOX = "true";
      runtime.env.DOMAIN_DELIVERY_CLASS = "immediate-preferred";
      // Real preflight failure: enabled doorbell with empty allowed views.
      runtime.env.DIRECT_DOORBELL = "true";
      runtime.env.DIRECT_DOORBELL_ALLOWED_VIEWS = "";
      runtime.env.DIRECT_DOORBELL_DEGRADATION = "fail-fast";
      delete runtime.env.DOWNSTREAM_DOORBELL;
      runtime.env.DOWNSTREAM_QUEUE = {
        send: async (row: DownstreamOutboxMessage) => {
          sent.push(row.eventId);
        },
      } as unknown as Queue<DownstreamOutboxMessage>;
    });
    try {
      const before = Date.now();
      expect(await runDurableObjectAlarm(tagStub(value))).toBe(true);
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(sent).toContain(eventId);
      const row = (await obligations(value)).find((item) => item.eventId === eventId);
      expect(row?.enqueuedAt).not.toBeNull();
      expect(row!.nextAttemptAt).toBeGreaterThanOrEqual(before);
    } finally {
      await runInDurableObject(tagStub(value), (instance) => {
        restoreEnv((instance as unknown as TagRuntime).env, saved!);
      });
    }
  });

  it("claims and Queue-sends when doorbell config parse throws but Queue is bound", async () => {
    const value = scope();
    const eventId = await seedPastDue(value, "config-throw");
    const sent: string[] = [];
    let saved: TagEnv | undefined;
    await runInDurableObject(tagStub(value), (instance) => {
      const runtime = instance as unknown as TagRuntime;
      saved = snapshotEnv(runtime.env);
      runtime.env.AUTO_DRAIN_OUTBOX = "true";
      runtime.env.DOMAIN_DELIVERY_CLASS = "immediate-preferred";
      runtime.env.DIRECT_DOORBELL = "true";
      runtime.env.DIRECT_DOORBELL_ALLOWED_VIEWS = "ReservationProjector";
      runtime.env.DIRECT_DOORBELL_DEGRADATION = "not-a-valid-mode";
      delete runtime.env.DOWNSTREAM_DOORBELL;
      runtime.env.DOWNSTREAM_QUEUE = {
        send: async (row: DownstreamOutboxMessage) => {
          sent.push(row.eventId);
        },
      } as unknown as Queue<DownstreamOutboxMessage>;
    });
    try {
      expect(await runDurableObjectAlarm(tagStub(value))).toBe(true);
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(sent).toContain(eventId);
      const row = (await obligations(value)).find((item) => item.eventId === eventId);
      expect(row?.enqueuedAt).not.toBeNull();
    } finally {
      await runInDurableObject(tagStub(value), (instance) => {
        restoreEnv((instance as unknown as TagRuntime).env, saved!);
      });
    }
  });

  it("still direct-delivers when doorbell is ready with Queue", async () => {
    const value = scope();
    const eventId = await seedPastDue(value, "ready-direct");
    const delivered: string[] = [];
    const sent: string[] = [];
    let saved: TagEnv | undefined;
    await runInDurableObject(tagStub(value), (instance) => {
      const runtime = instance as unknown as TagRuntime;
      saved = snapshotEnv(runtime.env);
      runtime.env.AUTO_DRAIN_OUTBOX = "true";
      runtime.env.DOMAIN_DELIVERY_CLASS = "immediate-preferred";
      runtime.env.DIRECT_DOORBELL = "true";
      runtime.env.DIRECT_DOORBELL_ALLOWED_VIEWS = "ReservationProjector";
      runtime.env.DIRECT_DOORBELL_DEGRADATION = "queued-degraded";
      runtime.env.DOWNSTREAM_DOORBELL = {
        deliver: async (row: DownstreamOutboxMessage) => {
          delivered.push(row.eventId);
          return { correlationId: "g172" };
        },
      };
      runtime.env.DOWNSTREAM_QUEUE = {
        send: async (row: DownstreamOutboxMessage) => {
          sent.push(row.eventId);
        },
      } as unknown as Queue<DownstreamOutboxMessage>;
    });
    try {
      expect(await runDurableObjectAlarm(tagStub(value))).toBe(true);
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(delivered).toContain(eventId);
      expect(sent).toContain(eventId);
    } finally {
      await runInDurableObject(tagStub(value), (instance) => {
        restoreEnv((instance as unknown as TagRuntime).env, saved!);
      });
    }
  });

  it("keeps G171 no-Queue fail-fast idle for outbox dues", async () => {
    const value = scope();
    expect((await append(value, "no-queue-idle")).status).toBe(201);
    const due = Date.now() + 60_000;
    let saved: TagEnv | undefined;
    await runInDurableObject(tagStub(value), (instance, state) => {
      saved = snapshotEnv((instance as unknown as TagRuntime).env);
      state.storage.sql.exec("UPDATE tag_outbox_obligation SET next_attempt_at = ? WHERE status = 'pending'", due);
      state.storage.sql.exec(`
        UPDATE tag_source_partition_registration
        SET status = 'registered', next_attempt_at = NULL, attempt_count = 0
      `);
    });
    try {
      const alarm = await runInDurableObject(tagStub(value), async (instance, state) => {
        const runtime = instance as unknown as TagRuntime;
        runtime.env.AUTO_DRAIN_OUTBOX = "true";
        delete runtime.env.DOWNSTREAM_QUEUE;
        delete runtime.env.DOWNSTREAM_DOORBELL;
        runtime.env.DOMAIN_DELIVERY_CLASS = "immediate-preferred";
        runtime.env.DIRECT_DOORBELL = "true";
        runtime.env.DIRECT_DOORBELL_ALLOWED_VIEWS = "ReservationProjector";
        runtime.env.DIRECT_DOORBELL_DEGRADATION = "fail-fast";
        return state.storage.transaction(async (txn) => {
          await runtime.rearmScheduler(txn);
          return state.storage.getAlarm();
        });
      });
      expect(alarm).toBeNull();
    } finally {
      await runInDurableObject(tagStub(value), (instance) => {
        restoreEnv((instance as unknown as TagRuntime).env, saved!);
      });
    }
  });

  it("append still fail-fasts before commit with and without Queue", async () => {
    for (const withQueue of [false, true] as const) {
      const value = scope();
      let saved: TagEnv | undefined;
      await runInDurableObject(tagStub(value), (instance) => {
        const runtime = instance as unknown as TagRuntime;
        saved = snapshotEnv(runtime.env);
        runtime.env.AUTO_DRAIN_OUTBOX = "true";
        runtime.env.DOMAIN_DELIVERY_CLASS = "immediate-preferred";
        runtime.env.DIRECT_DOORBELL = "true";
        runtime.env.DIRECT_DOORBELL_ALLOWED_VIEWS = "";
        runtime.env.DIRECT_DOORBELL_DEGRADATION = "fail-fast";
        delete runtime.env.DOWNSTREAM_DOORBELL;
        if (withQueue) {
          runtime.env.DOWNSTREAM_QUEUE = {
            send: async () => undefined,
          } as unknown as Queue<DownstreamOutboxMessage>;
        } else {
          delete runtime.env.DOWNSTREAM_QUEUE;
        }
      });
      try {
        const response = await append(value, `append-fail-${withQueue}`);
        expect(response.status, `withQueue=${withQueue}`).toBeGreaterThanOrEqual(500);
        expect(await obligations(value)).toEqual([]);
      } finally {
        await runInDurableObject(tagStub(value), (instance) => {
          restoreEnv((instance as unknown as TagRuntime).env, saved!);
        });
      }
    }
  });
});
