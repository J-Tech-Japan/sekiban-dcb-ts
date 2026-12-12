import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { PARTIAL_WRITE_FENCE_REASON, type TagFence, type TagRecord } from "../packages/dcb-runtime/src/tag/types";
import { ensureTagFenceInstalledAt } from "../packages/dcb-runtime/src/tag/TagSqlSchema";
import { scopeIdFor } from "../packages/dcb-runtime/src/scope/ScopeName";
import { TEST_SERVICE_ID_HEADER } from "../packages/dcb-runtime/src/service/ServiceIdentityProvider";
import { G32_FIXTURE_TIMESTAMP, g32EventId, g32Suid } from "./helpers/g32-fixtures";

const SERVICE_ID = "local-test-runtime";

async function tagPost(tag: string, path: string, body: unknown, serviceId = SERVICE_ID): Promise<Response> {
  return SELF.fetch(
    `https://commit.test/tags/${encodeURIComponent(serviceId)}/${encodeURIComponent(tag)}${path}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", [TEST_SERVICE_ID_HEADER]: serviceId },
      body: JSON.stringify(body),
    },
  );
}

async function tagState(tag: string, serviceId = SERVICE_ID): Promise<TagRecord> {
  const response = await SELF.fetch(
    `https://commit.test/tags/${encodeURIComponent(serviceId)}/${encodeURIComponent(tag)}/state`,
    { headers: { [TEST_SERVICE_ID_HEADER]: serviceId } },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as TagRecord;
}

function tagStub(serviceId: string, tag: string): DurableObjectStub {
  const namespace = (env as unknown as { readonly TAG: DurableObjectNamespace }).TAG;
  return namespace.get(scopeIdFor(namespace, { serviceId, doClass: "tag", identity: tag }));
}

function columnNames(sql: SqlStorage, table: string): string[] {
  return (sql.exec(`SELECT name FROM pragma_table_info('${table}')`).toArray() as Array<Record<string, unknown>>)
    .map((row) => String(row.name));
}

describe("SDT-G173 orphan partial_write fence clear", () => {
  it("stamps installedAt and clear-orphan opens the gate when locally unwritten", async () => {
    const tag = `g173-clear-${crypto.randomUUID()}`;
    const before = Date.now();
    expect((await tagPost(tag, "/fence/install", {
      reason: PARTIAL_WRITE_FENCE_REASON,
      attemptId: "orphan-1",
      epoch: 1,
    })).status).toBe(201);
    const after = Date.now();
    const state = await tagState(tag);
    const fence = state.fences.find((row) => row.attemptId === "orphan-1");
    expect(fence?.installedAt).toBeGreaterThanOrEqual(before);
    expect(fence?.installedAt).toBeLessThanOrEqual(after);

    // Gate is closed while the orphan fence is held.
    expect((await tagPost(tag, "/append", {
      attemptId: "blocked-writer",
      epoch: 0,
      candidates: [{
        eventId: g32EventId("g173-blocked"),
        suid: g32Suid("g173-blocked"),
        payload: JSON.stringify({ name: "g173" }),
        eventTags: [tag],
        allocatorLineageId: "g173-lineage",
        eventType: "G173Fixture",
        provenance: "g32",
        timestamp: G32_FIXTURE_TIMESTAMP,
      }],
    })).status).toBe(409);

    const cleared = await tagPost(tag, "/fence/clear-orphan", {
      attemptId: "orphan-1",
      epoch: 1,
      confirmedNoSiblingCommit: true,
    });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ status: "orphan-fence-cleared", idempotent: false });
    const afterClear = await tagState(tag);
    expect(afterClear.fences).toEqual([]);
    expect(afterClear.clearedFences.some((row) => row.attemptId === "orphan-1" && row.installedAt === fence?.installedAt)).toBe(true);

    // Gate opens: append succeeds after clear-orphan.
    expect((await tagPost(tag, "/append", {
      attemptId: "open-writer",
      epoch: 0,
      candidates: [{
        eventId: g32EventId("g173-open"),
        suid: g32Suid("g173-open"),
        payload: JSON.stringify({ name: "g173-open" }),
        eventTags: [tag],
        allocatorLineageId: "g173-lineage",
        eventType: "G173Fixture",
        provenance: "g32",
        timestamp: G32_FIXTURE_TIMESTAMP,
      }],
    })).status).toBe(201);
    expect((await tagState(tag)).events).toHaveLength(1);

    const idempotent = await tagPost(tag, "/fence/clear-orphan", {
      attemptId: "orphan-1",
      epoch: 1,
      confirmedNoSiblingCommit: true,
    });
    expect(idempotent.status).toBe(200);
    expect(await idempotent.json()).toMatchObject({ status: "orphan-fence-cleared", idempotent: true });
  });

  it("refuses without confirmation, wrong epoch (stale or higher), events, or repair scope", async () => {
    const tag = `g173-refuse-${crypto.randomUUID()}`;
    expect((await tagPost(tag, "/fence/install", {
      reason: PARTIAL_WRITE_FENCE_REASON,
      attemptId: "orphan-2",
      epoch: 2,
    })).status).toBe(201);

    expect((await tagPost(tag, "/fence/clear-orphan", {
      attemptId: "orphan-2",
      epoch: 2,
    })).status).toBe(400);

    // Stale (lower) epoch — exact match only.
    expect((await tagPost(tag, "/fence/clear-orphan", {
      attemptId: "orphan-2",
      epoch: 1,
      confirmedNoSiblingCommit: true,
    })).status).toBe(409);

    // Higher epoch also refuses — clear-orphan never advances.
    expect((await tagPost(tag, "/fence/clear-orphan", {
      attemptId: "orphan-2",
      epoch: 3,
      confirmedNoSiblingCommit: true,
    })).status).toBe(409);

    const missing = await tagPost(tag, "/fence/clear-orphan", {
      attemptId: "never-installed",
      epoch: 1,
      confirmedNoSiblingCommit: true,
    });
    expect(missing.status).toBe(404);

    // Events for the attempt → not locally unwritten.
    const withEvents = `g173-events-${crypto.randomUUID()}`;
    const serviceId = `g173-${crypto.randomUUID()}`;
    expect((await SELF.fetch(
      `https://tag.test/tags/${encodeURIComponent(serviceId)}/${encodeURIComponent(withEvents)}/append`,
      {
        method: "POST",
        headers: { "content-type": "application/json", [TEST_SERVICE_ID_HEADER]: serviceId },
        body: JSON.stringify({
          attemptId: "written-attempt",
          epoch: 0,
          candidates: [{
            eventId: g32EventId("g173-written"),
            suid: g32Suid("g173-written"),
            payload: JSON.stringify({ name: "g173" }),
            eventTags: [withEvents],
            allocatorLineageId: "g173-lineage",
            eventType: "G173Fixture",
            provenance: "g32",
            timestamp: G32_FIXTURE_TIMESTAMP,
          }],
        }),
      },
    )).status).toBe(201);
    expect((await tagPost(withEvents, "/fence/install", {
      reason: PARTIAL_WRITE_FENCE_REASON,
      attemptId: "written-attempt",
      epoch: 1,
    }, serviceId)).status).toBe(201);
    const blocked = await tagPost(withEvents, "/fence/clear-orphan", {
      attemptId: "written-attempt",
      epoch: 1,
      confirmedNoSiblingCommit: true,
    }, serviceId);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ code: "fence_not_locally_unwritten" });

    // Repair scope blocks clear-orphan.
    const scoped = `g173-scope-${crypto.randomUUID()}`;
    expect((await tagPost(scoped, "/fence/install", {
      reason: PARTIAL_WRITE_FENCE_REASON,
      attemptId: "scoped-attempt",
      epoch: 1,
    })).status).toBe(201);
    await runInDurableObject(tagStub(SERVICE_ID, scoped), async (instance, state) => {
      const runtime = instance as unknown as {
        commit(txn: DurableObjectTransaction, record: TagRecord, patch: Partial<TagRecord>): Promise<TagRecord>;
        recordFor(txn: DurableObjectTransaction, tag: string): Promise<{ record: TagRecord }>;
      };
      await state.storage.transaction(async (txn) => {
        const loaded = await runtime.recordFor(txn, scoped);
        await runtime.commit(txn, loaded.record, {
          repairScope: [{
            attemptId: "scoped-attempt",
            eventId: g32EventId("g173-scope"),
            suid: g32Suid("g173-scope"),
            payload: "{}",
            eventTags: [scoped],
            allocatorLineageId: "g173-lineage",
            eventType: "G173Fixture",
            provenance: "g32",
            timestamp: G32_FIXTURE_TIMESTAMP,
          }],
          repairScopeVersion: 1,
        });
      });
    });
    const scopedBlocked = await tagPost(scoped, "/fence/clear-orphan", {
      attemptId: "scoped-attempt",
      epoch: 1,
      confirmedNoSiblingCommit: true,
    });
    expect(scopedBlocked.status).toBe(409);
  });

  it("migrates pre-G173 stores, preserves age across real rewrite, and never expires on alarm", async () => {
    const tag = `g173-age-${crypto.randomUUID()}`;
    expect((await tagPost(tag, "/fence/install", {
      reason: PARTIAL_WRITE_FENCE_REASON,
      attemptId: "age-1",
      epoch: 1,
    })).status).toBe(201);
    const installedAt = (await tagState(tag)).fences[0]?.installedAt;
    expect(installedAt).toEqual(expect.any(Number));

    // Same-epoch reinstall is idempotent and keeps age.
    expect((await tagPost(tag, "/fence/install", {
      reason: PARTIAL_WRITE_FENCE_REASON,
      attemptId: "age-1",
      epoch: 1,
    })).status).toBe(200);
    expect((await tagState(tag)).fences[0]?.installedAt).toBe(installedAt);

    // Real rewrite via a second fence install must keep the first fence's age.
    expect((await tagPost(tag, "/fence/install", {
      reason: PARTIAL_WRITE_FENCE_REASON,
      attemptId: "age-2",
      epoch: 1,
    })).status).toBe(201);
    const afterRewrite = await tagState(tag);
    expect(afterRewrite.fences).toHaveLength(2);
    expect(afterRewrite.fences.find((row) => row.attemptId === "age-1")?.installedAt).toBe(installedAt);
    expect(afterRewrite.fences.find((row) => row.attemptId === "age-2")?.installedAt).toEqual(expect.any(Number));

    // Alarm / scheduler path never expires partial_write fences.
    await runInDurableObject(tagStub(SERVICE_ID, tag), async (_instance, state) => {
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(tagStub(SERVICE_ID, tag))).toBe(true);
    const afterAlarm = await tagState(tag);
    expect(afterAlarm.fences).toHaveLength(2);
    expect(afterAlarm.fences.find((row) => row.attemptId === "age-1")?.installedAt).toBe(installedAt);

    // Pre-G173 store: drop installed_at, re-run guarded ADD COLUMN, legacy NULL survives rewrite.
    await runInDurableObject(tagStub(SERVICE_ID, tag), async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("ALTER TABLE tag_fence DROP COLUMN installed_at");
      sql.exec("ALTER TABLE tag_cleared_fence DROP COLUMN installed_at");
      expect(columnNames(sql, "tag_fence")).not.toContain("installed_at");
      expect(columnNames(sql, "tag_cleared_fence")).not.toContain("installed_at");
      ensureTagFenceInstalledAt(sql);
      expect(columnNames(sql, "tag_fence")).toContain("installed_at");
      expect(columnNames(sql, "tag_cleared_fence")).toContain("installed_at");
      // Existing rows stay NULL (unknown age) after migration.
      const nullAges = sql.exec(
        "SELECT COUNT(*) AS n FROM tag_fence WHERE installed_at IS NULL",
      ).one() as { n: number };
      expect(Number(nullAges.n)).toBeGreaterThan(0);
    });
    const migrated = await tagState(tag);
    expect(migrated.fences.every((row) => row.installedAt === undefined)).toBe(true);

    // Real rewrite after migration must not invent "now" for legacy null ages.
    expect((await tagPost(tag, "/fence/install", {
      reason: PARTIAL_WRITE_FENCE_REASON,
      attemptId: "age-3",
      epoch: 1,
    })).status).toBe(201);
    const afterLegacyRewrite = await tagState(tag);
    const legacy = afterLegacyRewrite.fences.find((row) => row.attemptId === "age-1") as TagFence | undefined;
    expect(legacy?.installedAt).toBeUndefined();
    expect(afterLegacyRewrite.fences.find((row) => row.attemptId === "age-3")?.installedAt).toEqual(expect.any(Number));
  });
});
