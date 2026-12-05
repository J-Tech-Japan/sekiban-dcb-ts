import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { run, loadComposition, isDiagnostic, defaultDeps, PROFILE_ID, WORK_QUEUE_RESOURCE_ID, PRODUCER_EDGE_KIND } from "./g155-remote-topology-reconcile.mjs";

// Live, read-only Cloudflare API adapter for the meeting-room-cloudflare remote
// Queue topology. It requests the account's queue list, the consumers of the
// work queue and of the dead-letter queue, and the settings of the declared
// producer Worker only; checks that every list is complete; reduces the
// responses to the offline gate's snapshot forms and hands them to the offline
// gate's run. It adds no compare rule: the verdict is the offline gate's.
// --self-test uses an injected transport and an injected environment and never
// opens a socket. --live needs a read-only API token and is an operator action.
// No credential, account id, request URL, response body, status text or header
// is ever written to any output.

export const LIVE_REASONS = Object.freeze({
  USAGE: "usage",
  LIVE_TOKEN_MISSING: "live-token-missing",
  LIVE_ACCOUNT_MISSING: "live-account-missing",
  LIVE_ACCOUNT_INVALID: "live-account-invalid",
  LIVE_NETWORK: "live-network",
  LIVE_HTTP: "status-<nnn>",
  LIVE_API_ERROR: "live-api-error",
  LIVE_SHAPE: "live-shape",
  LIVE_PAGINATION: "live-pagination",
  LIVE_QUEUE_ABSENT: "live-queue-absent",
  INTERNAL: "internal",
});

export const API_BASE = "https://api.cloudflare.com/client/v4";

const HEX32 = /^[0-9a-f]{32}$/;
const SCRIPT_NAME = /^[a-z0-9_-]{1,63}$/;
const PER_PAGE = 100;
const MAX_PAGES = 20;
const TIMEOUT_MS = 15000;
const PROVED = Object.freeze(["work-queue-consumers", "dlq-consumers", "work-dead-letter-queue-field", "producers"]);
const INTERNAL_LINE = JSON.stringify({ code: "INTERNAL", path: "-", reason: LIVE_REASONS.INTERNAL });

export class LiveTopologyDiagnostic extends Error {
  constructor(code) {
    super(code);
    this.name = "LiveTopologyDiagnostic";
  }
}

class SelfTestFailure extends Error {
  constructor(id) {
    super(`self-test failed: ${id}`);
    this.name = "SelfTestFailure";
    this.mutationId = id;
  }
}

function failLive(code, path, status) {
  if (!Object.hasOwn(LIVE_REASONS, code)) throw new Error("g159 code is not in the finite set");
  const reason = code === "LIVE_HTTP" ? `status-${status}` : LIVE_REASONS[code];
  const error = new LiveTopologyDiagnostic(code);
  error.diagnostic = Object.freeze({ code, path, reason });
  throw error;
}

function isAnyDiagnostic(error) {
  return isDiagnostic(error) || error instanceof LiveTopologyDiagnostic;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

// Pure: the workerName of the single component that owns the producer-binding
// edge(s) to the work queue. Anything but exactly one valid name is internal.
export function declaredProducerWorker(manifest) {
  if (!isPlainObject(manifest) || !Array.isArray(manifest.edges) || !Array.isArray(manifest.components)) failLive("INTERNAL", "-");
  const names = [];
  for (const edge of manifest.edges) {
    if (!isPlainObject(edge) || edge.kind !== PRODUCER_EDGE_KIND || edge.to !== WORK_QUEUE_RESOURCE_ID) continue;
    const component = manifest.components.find((candidate) => isPlainObject(candidate) && candidate.id === edge.from);
    if (component === undefined) failLive("INTERNAL", "-");
    names.push(component.workerName);
  }
  const distinct = [...new Set(names)];
  if (distinct.length !== 1 || typeof distinct[0] !== "string" || !SCRIPT_NAME.test(distinct[0])) failLive("INTERNAL", "-");
  return distinct[0];
}

// Pure: resolves the work queue and the dead-letter queue by name in the
// completeness-checked queue list. Only the two entries' counts, ids and the
// work queue's producers are kept.
export function resolveQueues(entries, names) {
  const work = entries.filter((entry) => entry.queue_name === names.work);
  if (work.length === 0) failLive("LIVE_QUEUE_ABSENT", "work-queue");
  if (work.length > 1) failLive("LIVE_SHAPE", "queues");
  const dlq = entries.filter((entry) => entry.queue_name === names.dlq);
  if (dlq.length === 0) failLive("LIVE_QUEUE_ABSENT", "dlq");
  if (dlq.length > 1) failLive("LIVE_SHAPE", "queues");
  const [w] = work;
  const [d] = dlq;
  if (!HEX32.test(w.queue_id)) failLive("LIVE_SHAPE", "queues");
  if (!HEX32.test(d.queue_id)) failLive("LIVE_SHAPE", "queues");
  if (!Array.isArray(w.producers) || !Number.isInteger(w.producers_total_count)) failLive("LIVE_SHAPE", "queues/work-queue/producers");
  if (!Number.isInteger(w.consumers_total_count)) failLive("LIVE_SHAPE", "work-queue/consumers");
  if (!Number.isInteger(d.consumers_total_count)) failLive("LIVE_SHAPE", "dlq/consumers");
  if (w.producers.length !== w.producers_total_count) failLive("LIVE_PAGINATION", "queues/work-queue/producers");
  return {
    work: { id: w.queue_id, producers: w.producers, consumersTotal: w.consumers_total_count, producersTotal: w.producers_total_count },
    dlq: { id: d.queue_id, consumersTotal: d.consumers_total_count },
  };
}

// Pure: one consumer row reduced to the offline row form; script_name is the
// offline gate's name alias. Every other field is dropped.
export function reduceConsumerRow(row, role, index) {
  if (!isPlainObject(row)) failLive("LIVE_SHAPE", `${role}/consumers/${index}`);
  const reduced = {};
  if (Object.hasOwn(row, "type")) reduced.type = row.type;
  if (Object.hasOwn(row, "script")) reduced.script = row.script;
  if (Object.hasOwn(row, "script_name")) reduced.name = row.script_name;
  if (Object.hasOwn(row, "dead_letter_queue")) reduced.dead_letter_queue = row.dead_letter_queue;
  return reduced;
}

// Pure: the offline bundle form.
export function reduceBundle(workRows, dlqRows, names) {
  return { queues: [{ queue: names.work, consumers: workRows }, { queue: names.dlq, consumers: dlqRows }] };
}

// Pure: every producer entry is validated before anything is filtered. Only
// the declared worker is the owner; any other worker or non-worker is foreign.
export function classifyProducers(producers, owner) {
  const path = "queues/work-queue/producers";
  const entries = [];
  const scripts = new Set();
  let ownerIndex = -1;
  for (const [index, producer] of producers.entries()) {
    if (!isPlainObject(producer) || !isNonEmptyString(producer.type)) failLive("LIVE_SHAPE", path);
    if (producer.type === "worker") {
      if (!isNonEmptyString(producer.script) || !SCRIPT_NAME.test(producer.script)) failLive("LIVE_SHAPE", path);
      if (scripts.has(producer.script)) failLive("LIVE_SHAPE", path);
      scripts.add(producer.script);
      if (producer.script === owner) {
        entries.push("owner");
        ownerIndex = index;
        continue;
      }
    }
    entries.push("foreign");
  }
  return { entries, ownerIndex };
}

// Pure: the owner's settings bindings, validated in full before any filter.
export function validateBindings(bindings, index) {
  const base = `producers/scripts/${index}/settings`;
  if (!Array.isArray(bindings)) failLive("LIVE_SHAPE", base);
  const names = new Set();
  for (const [j, binding] of bindings.entries()) {
    const path = `${base}/bindings/${j}`;
    if (!isPlainObject(binding) || !isNonEmptyString(binding.type) || !isNonEmptyString(binding.name)) failLive("LIVE_SHAPE", path);
    if (binding.type === "queue" && !isNonEmptyString(binding.queue_name)) failLive("LIVE_SHAPE", path);
    if (names.has(binding.name)) failLive("LIVE_SHAPE", path);
    names.add(binding.name);
  }
  return bindings;
}

// Pure: the offline producers form. Every producer entry yields at least one
// row; a foreign entry never carries a binding.
export function reduceProducers(classified, ownerBindings, producerQueue) {
  const rows = [];
  for (const kind of classified.entries) {
    if (kind === "owner") {
      const matched = ownerBindings.filter((binding) => binding.type === "queue" && binding.queue_name === producerQueue);
      if (matched.length === 0) rows.push({ queue: producerQueue });
      for (const binding of matched) rows.push({ binding: binding.name, queue: binding.queue_name });
      continue;
    }
    rows.push({ queue: producerQueue });
  }
  return { queue: producerQueue, producers: rows };
}

export const defaultLiveDeps = Object.freeze({ fetch: globalThis.fetch, env: process.env, g155Deps: defaultDeps });

export function checkArgv(argv) {
  if (Array.isArray(argv) && argv.length === 1 && argv[0] === "--self-test") return "self-test";
  if (Array.isArray(argv) && argv.length === 1 && argv[0] === "--live") return "live";
  failLive("USAGE", "argv");
}

// The single network call site. Envelope order: network, status, body text,
// JSON object, success. The caller checks the result type and completeness.
async function request(deps, url, stage, token) {
  let response;
  try {
    response = await deps.fetch(url, { method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    failLive("LIVE_NETWORK", stage);
  }
  if (!isPlainObject(response)) failLive("LIVE_SHAPE", stage);
  const { status } = response;
  if (!Number.isInteger(status) || status < 100 || status > 599) failLive("LIVE_SHAPE", stage);
  if (status < 200 || status > 299) failLive("LIVE_HTTP", stage, status);
  let text;
  try {
    text = await response.text();
  } catch {
    failLive("LIVE_NETWORK", stage);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    failLive("LIVE_SHAPE", stage);
  }
  if (!isPlainObject(body)) failLive("LIVE_SHAPE", stage);
  if (body.success !== true) failLive("LIVE_API_ERROR", stage);
  return body;
}

const INFO_KEYS = Object.freeze(["page", "per_page", "total_pages", "total_count"]);

async function listQueues(deps, accountPath, token) {
  const entries = [];
  let first;
  for (let n = 1; ; n += 1) {
    const body = await request(deps, `${accountPath}/queues?page=${n}&per_page=${PER_PAGE}`, "queues", token);
    const { result } = body;
    const info = body.result_info;
    if (!Array.isArray(result)) failLive("LIVE_SHAPE", "queues");
    if (!isPlainObject(info) || INFO_KEYS.some((key) => !Number.isInteger(info[key]))) failLive("LIVE_SHAPE", "queues");
    for (const entry of result) {
      if (!isPlainObject(entry) || !isNonEmptyString(entry.queue_name) || !isNonEmptyString(entry.queue_id)) failLive("LIVE_SHAPE", "queues");
    }
    if (info.page !== n || info.per_page !== PER_PAGE) failLive("LIVE_PAGINATION", "queues");
    if (info.total_pages < 1 || info.total_pages > MAX_PAGES) failLive("LIVE_PAGINATION", "queues");
    if (first !== undefined && (info.total_pages !== first.totalPages || info.total_count !== first.totalCount)) failLive("LIVE_PAGINATION", "queues");
    if (result.length > PER_PAGE) failLive("LIVE_PAGINATION", "queues");
    if (n < info.total_pages && result.length !== PER_PAGE) failLive("LIVE_PAGINATION", "queues");
    if (first === undefined) first = { totalPages: info.total_pages, totalCount: info.total_count };
    entries.push(...result);
    if (n === first.totalPages) break;
  }
  if (entries.length !== first.totalCount) failLive("LIVE_PAGINATION", "queues");
  const ids = new Set();
  for (const entry of entries) {
    if (ids.has(entry.queue_id)) failLive("LIVE_PAGINATION", "queues");
    ids.add(entry.queue_id);
  }
  return entries;
}

async function listConsumers(deps, accountPath, token, queueId, role, total) {
  const stage = `${role}/consumers`;
  const body = await request(deps, `${accountPath}/queues/${encodeURIComponent(queueId)}/consumers?page=1&per_page=${PER_PAGE}`, stage, token);
  const { result } = body;
  if (!Array.isArray(result)) failLive("LIVE_SHAPE", stage);
  const hasInfo = Object.hasOwn(body, "result_info");
  const info = body.result_info;
  if (hasInfo) {
    if (!isPlainObject(info)) failLive("LIVE_SHAPE", stage);
    if (INFO_KEYS.some((key) => Object.hasOwn(info, key) && !Number.isInteger(info[key]))) failLive("LIVE_SHAPE", stage);
  }
  if (result.length > PER_PAGE || result.length !== total) failLive("LIVE_PAGINATION", stage);
  if (hasInfo) {
    const empty = result.length === 0;
    const agrees = (key) => {
      const value = info[key];
      switch (key) {
        case "page":
          return value === 1;
        case "per_page":
          return value === PER_PAGE;
        case "total_count":
          return value === result.length;
        case "total_pages":
          return empty ? value === 0 || value === 1 : value === 1;
        default:
          return true;
      }
    };
    if (INFO_KEYS.some((key) => Object.hasOwn(info, key) && !agrees(key))) failLive("LIVE_PAGINATION", stage);
  }
  return result;
}

async function ownerSettings(deps, accountPath, token, owner, ownerIndex) {
  const stage = `producers/scripts/${ownerIndex}/settings`;
  const body = await request(deps, `${accountPath}/workers/scripts/${encodeURIComponent(owner)}/settings`, stage, token);
  const { result } = body;
  if (!isPlainObject(result) || !Object.hasOwn(result, "bindings")) failLive("LIVE_SHAPE", stage);
  return validateBindings(result.bindings, ownerIndex);
}

// Stages: env, composition, every request with its completeness checks, then
// reduce, then the offline run on the bundle and on the producers. Returns the
// three output lines only after both runs succeed.
export async function runLive(deps) {
  const token = deps.env.CLOUDFLARE_API_TOKEN;
  if (typeof token !== "string" || token.trim().length === 0) failLive("LIVE_TOKEN_MISSING", "env/CLOUDFLARE_API_TOKEN");
  const account = deps.env.CLOUDFLARE_ACCOUNT_ID;
  if (typeof account !== "string" || account.length === 0) failLive("LIVE_ACCOUNT_MISSING", "env/CLOUDFLARE_ACCOUNT_ID");
  if (!HEX32.test(account)) failLive("LIVE_ACCOUNT_INVALID", "env/CLOUDFLARE_ACCOUNT_ID");

  const g155Deps = deps.g155Deps;
  const composition = loadComposition(g155Deps);
  const owner = declaredProducerWorker(g155Deps.loadManifest());
  const names = { work: composition.queue, dlq: composition.dlqQueue };

  const accountPath = `${API_BASE}/accounts/${encodeURIComponent(account)}`;
  const entries = await listQueues(deps, accountPath, token);
  const queues = resolveQueues(entries, names);
  const classified = classifyProducers(queues.work.producers, owner);
  const workResult = await listConsumers(deps, accountPath, token, queues.work.id, "work-queue", queues.work.consumersTotal);
  const dlqResult = await listConsumers(deps, accountPath, token, queues.dlq.id, "dlq", queues.dlq.consumersTotal);
  const ownerBindings = classified.ownerIndex === -1 ? undefined : await ownerSettings(deps, accountPath, token, owner, classified.ownerIndex);

  const workRows = workResult.map((row, index) => reduceConsumerRow(row, "work-queue", index));
  const dlqRows = dlqResult.map((row, index) => reduceConsumerRow(row, "dlq", index));
  const bundleText = JSON.stringify(reduceBundle(workRows, dlqRows, names));
  const producersText = JSON.stringify(reduceProducers(classified, ownerBindings, composition.producerQueue));

  const argv = ["--remote-snapshot", "live"];
  const bundleResult = run(argv, { ...g155Deps, readSnapshot: () => bundleText });
  const producersResult = run(argv, { ...g155Deps, readSnapshot: () => producersText });
  return [
    JSON.stringify(bundleResult),
    JSON.stringify(producersResult),
    JSON.stringify({ result: "ok", profileId: PROFILE_ID, mode: "live", source: "cloudflare-api", proved: PROVED }),
  ];
}

// Buffered: never writes to the process streams.
export async function cli(argv, deps, { forceFailure = false } = {}) {
  try {
    if (checkArgv(argv) === "self-test") {
      const summary = await runSelfTest({ forceFailure });
      return { exitCode: 0, stdout: `${JSON.stringify(summary)}\n`, stderr: "" };
    }
    const lines = await runLive(deps);
    return { exitCode: 0, stdout: lines.map((line) => `${line}\n`).join(""), stderr: "" };
  } catch (error) {
    if (isAnyDiagnostic(error)) {
      return { exitCode: error.diagnostic.code === "USAGE" ? 2 : 1, stdout: "", stderr: `${JSON.stringify(error.diagnostic)}\n` };
    }
    if (error instanceof SelfTestFailure) {
      return { exitCode: 1, stdout: "", stderr: `${INTERNAL_LINE}\nself-test failed: ${error.mutationId}\n` };
    }
    return { exitCode: 1, stdout: "", stderr: `${INTERNAL_LINE}\n` };
  }
}

const CANARIES = Object.freeze({
  token: "g159-canary-token",
  account: "c159c159c159c159c159c159c159c159",
  workQueueId: "c159" + "1".repeat(28),
  dlqQueueId: "c159" + "2".repeat(28),
  apiError: "g159-canary-api-error",
  bodyText: "g159-canary-body-text",
  network: "g159-canary-network",
  staleScript: "g159-canary-stale-script",
  consumerSetting: "g159-canary-consumer-setting",
  consumerId: "g159-canary-consumer-id",
  foreignScript: "g159-canary-foreign-script",
  staleBinding: "G159_CANARY_STALE_BINDING",
  key: "g159-canary-key",
  otherQueue: "g159-canary-other-queue",
  foreignBinding: "G159_CANARY_FOREIGN_BINDING",
  foreignQueue: "g159-canary-foreign-queue",
  bucket: "g159-canary-bucket",
  statusText: "g159-canary-status-text",
  header: "g159-canary-header",
});

const ALLOWED_IMPORTS = ["./g155-remote-topology-reconcile.mjs", "node:fs", "node:url"];

function selfScan() {
  const source = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const forbidden = [
    "child_" + "process",
    "spa" + "wn",
    "exec" + "File",
    "node:" + "http",
    "und" + "ici",
    "process" + ".env[",
    "." + "statusText",
    "." + "headers.get(",
    "." + "headers.entries(",
    "response" + ".url",
    "console" + ".log",
    "write" + "File",
    "append" + "File",
    "create" + "WriteStream",
    "mk" + "dir",
    "rm" + "Sync",
  ];
  if (forbidden.some((needle) => source.includes(needle))) throw new SelfTestFailure("self-scan");
  if (source.toLowerCase().includes("wran" + "gler")) throw new SelfTestFailure("self-scan");
  const count = (needle) => source.split(needle).length - 1;
  const exact = [
    ["https" + "://api.cloudflare.com" + "/client/v4", 1],
    ["fet" + "ch(", 1],
    ["deps.fet" + "ch(", 1],
    ["globalThis" + ".fetch", 1],
    ["redirect: " + '"err' + 'or"', 1],
    ["proc" + "ess.env", 2],
    ["proc" + "ess.env" + ".SDT_G159_FORCE_FAILURE", 1],
    ["env: proc" + "ess.env", 1],
    ["env" + ".CLOUDFLARE_", 2],
    ["deps.env" + ".CLOUDFLARE_API_TOKEN", 1],
    ["deps.env" + ".CLOUDFLARE_ACCOUNT_ID", 1],
  ];
  if (exact.some(([needle, expected]) => count(needle) !== expected)) throw new SelfTestFailure("self-scan-counts");
  const imports = [...source.matchAll(/^import[\s\S]*?from "([^"]+)";$/gm)].map((match) => match[1]).sort();
  if (JSON.stringify(imports) !== JSON.stringify(ALLOWED_IMPORTS)) throw new SelfTestFailure("self-scan-imports");
  const fsImports = [...source.matchAll(/^import \{([^}]*)\} from "node:fs";$/gm)].map((match) => match[1].trim());
  if (JSON.stringify(fsImports) !== JSON.stringify(["readFileSync"])) throw new SelfTestFailure("self-scan-imports");
}

// The offline gate's reason literals for the codes these rows reach; the
// offline REASONS table is deliberately not imported.
const OFFLINE_REASONS = Object.freeze({
  REMOTE_IDENTITY: "remote-identity",
  UNDECLARED_REMOTE: "undeclared-remote",
  MISSING_REMOTE: "missing-remote",
  REMOTE_SHAPE: "remote-shape",
});

export async function runSelfTest({ forceFailure = false } = {}) {
  const C = CANARIES;
  const { statusText: statusCanary, header: headerCanary } = CANARIES;
  const g = defaultDeps;
  const baseManifest = g.loadManifest();
  const baseMapping = g.loadMapping();
  g.validateManifest(baseManifest, baseMapping);
  const W = declaredProducerWorker(baseManifest);
  if (W !== "sekiban-dcb-meeting-room-cloudflare-only") throw new SelfTestFailure("declared-worker-set");
  const downstream = baseMapping.resources.DOWNSTREAM_QUEUE;
  const Q = downstream.consumerQueue;
  const D = downstream.dead_letter_queue;
  const PQ = downstream.queue;
  const B = "DOWNSTREAM_QUEUE";
  const composition = loadComposition(g);

  const mutations = [];
  const rendered = [];
  const envRecords = [];
  const zeroCallRows = [];

  const expectedLines = [
    JSON.stringify({
      result: "ok",
      profileId: PROFILE_ID,
      mode: "bundle",
      queues: {
        "work-queue": { queue: composition.queue, declared: composition.declared, remoteConsumers: 1 },
        dlq: { queue: composition.dlqQueue, declared: composition.dlqDeclared, remoteConsumers: 0 },
      },
    }),
    JSON.stringify({ result: "ok", profileId: PROFILE_ID, mode: "producers", queue: composition.producerQueue, declared: composition.producerDeclared, remoteProducers: 1 }),
    JSON.stringify({ result: "ok", profileId: PROFILE_ID, mode: "live", source: "cloudflare-api", proved: ["work-queue-consumers", "dlq-consumers", "work-dead-letter-queue-field", "producers"] }),
  ];
  const expectedStdout = expectedLines.map((line) => `${line}\n`).join("");

  // Fixture world: in-process literals shaped after the published API reference.
  const owner = () => ({ type: "worker", script: W });
  const validB = () => ({ type: "queue", name: B, queue_name: PQ });
  const otherEntry = (n) => ({ queue_id: n.toString(16).padStart(32, "0"), queue_name: `${C.otherQueue}-${n}`, producers: [], producers_total_count: 0, consumers_total_count: 0 });
  const baseWorld = () => ({
    pages: [
      {
        result: [
          { queue_id: C.workQueueId, queue_name: Q, created_on: C.key, producers: [owner()], producers_total_count: 1, consumers_total_count: 1, settings: { [C.key]: C.consumerSetting } },
          { queue_id: C.dlqQueueId, queue_name: D, producers: [], producers_total_count: 0, consumers_total_count: 0 },
          { queue_id: "c159" + "3".repeat(28), queue_name: C.otherQueue, producers: [], producers_total_count: 0, consumers_total_count: 0 },
        ],
        result_info: { page: 1, per_page: 100, count: 3, total_pages: 1, total_count: 3 },
      },
    ],
    work: { result: [{ type: "worker", script_name: W, dead_letter_queue: D, consumer_id: C.consumerId, queue_name: Q, settings: { batch_size: 10, [C.key]: C.consumerSetting } }], result_info: { page: 1, per_page: 100, total_pages: 1, total_count: 1 } },
    dlq: { result: [], result_info: { page: 1, per_page: 100, count: 0, total_pages: 0, total_count: 0 } },
    settings: {
      [W]: { result: { bindings: [validB(), { type: "d1", name: "D1", id: C.consumerId }] } },
      [C.foreignScript]: { result: { bindings: [validB()] } },
    },
    faults: {},
  });
  const workEntry = (world) => world.pages[0].result[0];
  const dlqEntry = (world) => world.pages[0].result[1];
  const setPage = (world, index, result, info = {}) => {
    world.pages[index] = { result, result_info: { page: index + 1, per_page: 100, count: result.length, total_pages: 1, total_count: result.length, ...info } };
  };
  // Replaces a role's consumer rows and keeps the E1 count and the E2
  // result_info total_count / total_pages in agreement with the new row count.
  const setConsumers = (world, role, rows) => {
    const body = role === "work" ? world.work : world.dlq;
    body.result = rows;
    if (isPlainObject(body.result_info)) {
      body.result_info.total_count = rows.length;
      if (Object.hasOwn(body.result_info, "total_pages")) body.result_info.total_pages = rows.length === 0 ? 0 : 1;
    }
    (role === "work" ? workEntry(world) : dlqEntry(world)).consumers_total_count = rows.length;
  };
  const setProducers = (world, producers) => {
    workEntry(world).producers = producers;
    workEntry(world).producers_total_count = producers.length;
  };
  const setBindings = (world, bindings) => {
    world.settings[W].result.bindings = bindings;
  };
  const withDlqStale = (world) => {
    setConsumers(world, "dlq", [{ type: "worker", script_name: C.staleScript, dead_letter_queue: null }]);
    return world;
  };
  const pagedWorld = () => {
    const world = baseWorld();
    const base = world.pages[0].result;
    const others = Array.from({ length: 100 }, (_, i) => otherEntry(i + 1));
    world.pages = [];
    setPage(world, 0, others, { total_pages: 2, total_count: 102 });
    setPage(world, 1, [base[0], base[1]], { total_pages: 2, total_count: 102 });
    return world;
  };
  const make = (mutate, start = baseWorld) => () => {
    const world = start();
    mutate(world);
    return world;
  };

  // Injected transport. The key is method plus path and query; an unknown key
  // answers 404 so a wrong URL is red, never a hang.
  const fakeResponse = (url, status, text) => ({ status, statusText: statusCanary, headers: { "x-g159": headerCanary }, url: `${url}#${headerCanary}`, text: async () => text });
  const respond = (body) => JSON.stringify({ success: true, errors: [], messages: [], ...body });
  const prefix = `GET ${"/client" + "/v4"}/accounts/${C.account}`;
  const router = (world, calls) => async (url, init) => {
    calls.push({ url, init });
    const parsed = new URL(url);
    const key = `${init.method} ${parsed.pathname}${parsed.search}`;
    let stage;
    let body;
    for (const [index, page] of world.pages.entries()) {
      if (key === `${prefix}/queues?page=${index + 1}&per_page=100`) [stage, body] = ["e1", page];
    }
    if (key === `${prefix}/queues/${C.workQueueId}/consumers?page=1&per_page=100`) [stage, body] = ["e2-work", world.work];
    if (key === `${prefix}/queues/${C.dlqQueueId}/consumers?page=1&per_page=100`) [stage, body] = ["e2-dlq", world.dlq];
    for (const name of Object.keys(world.settings)) {
      if (key === `${prefix}/workers/scripts/${name}/settings`) [stage, body] = ["e3", world.settings[name]];
    }
    if (stage === undefined) return fakeResponse(url, 404, JSON.stringify({ success: false, errors: [{ message: C.apiError }] }));
    const fault = world.faults[stage];
    if (fault !== undefined) return fault(url, body);
    return fakeResponse(url, 200, respond(body));
  };
  const httpFault = (status) => (url) => fakeResponse(url, status, JSON.stringify({ success: false, errors: [{ message: C.apiError }] }));
  const FAULTS = {
    reject: (url) => {
      throw new Error(`${url} ${C.network}`);
    },
    redirect: (url) => {
      throw new TypeError(`redirect mode is set to error ${url} ${C.network}`);
    },
    302: httpFault(302),
    401: httpFault(401),
    403: httpFault(403),
    500: httpFault(500),
    "non-json": (url) => fakeResponse(url, 200, `<html>${C.bodyText}`),
    "api-error": (url) => fakeResponse(url, 200, JSON.stringify({ success: false, errors: [{ code: 10000, message: C.apiError }], messages: [C.apiError], result: null })),
    "status-fractional": (url, body) => fakeResponse(url, 200.5, respond(body)),
    "status-out-of-range": (url, body) => fakeResponse(url, 600, respond(body)),
    "text-reject": (url) => ({
      ...fakeResponse(url, 200, ""),
      text: async () => {
        throw new Error(C.network);
      },
    }),
    "body-array": (url) => fakeResponse(url, 200, "[]"),
    "success-absent": (url, body) => fakeResponse(url, 200, JSON.stringify({ errors: [], messages: [], ...body })),
  };
  const withFault = (stage, kind, start = baseWorld) => make((world) => {
    world.faults[stage] = FAULTS[kind];
  }, start);

  const goodEnv = Object.freeze({ CLOUDFLARE_API_TOKEN: C.token, CLOUDFLARE_ACCOUNT_ID: C.account });
  const spyEnv = (values, reads) => new Proxy(Object.freeze({ ...values }), {
    get(target, key) {
      reads.push(key);
      return target[key];
    },
  });
  const liveDeps = (world, envValues = goodEnv, g155Deps = g) => {
    const calls = [];
    const reads = [];
    return { deps: { fetch: router(world, calls), env: spyEnv(envValues, reads), g155Deps }, calls, reads };
  };

  // Request list check: URL parts and the full init object.
  const expectedInitKeys = JSON.stringify(["headers", "method", "redirect", "signal"]);
  const expectedHeaderKeys = JSON.stringify(["Accept", "Authorization"]);
  const checkRequest = (call, tail) => {
    if (typeof call.url !== "string") return false;
    const parsed = new URL(call.url);
    if (parsed.protocol !== "https" + ":" || parsed.host !== "api.cloudflare.com" || parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") return false;
    if (parsed.pathname + parsed.search !== "/client" + "/v4" + tail) return false;
    const { init } = call;
    if (!isPlainObject(init) || JSON.stringify(Object.keys(init).sort()) !== expectedInitKeys) return false;
    if (init.method !== "GET" || init.redirect !== "err" + "or") return false;
    if (!(init.signal instanceof AbortSignal) || init.signal.aborted) return false;
    if (!isPlainObject(init.headers) || JSON.stringify(Object.keys(init.headers).sort()) !== expectedHeaderKeys) return false;
    return init.headers.Authorization === `Bearer ${C.token}` && init.headers.Accept === "application/json";
  };
  const acct = `/accounts/${C.account}`;
  const e1Tail = (n) => `${acct}/queues?page=${n}&per_page=100`;
  const e2Tail = (id) => `${acct}/queues/${id}/consumers?page=1&per_page=100`;
  const e3Tail = `${acct}/workers/scripts/${W}/settings`;
  const greenRequests = [e1Tail(1), e2Tail(C.workQueueId), e2Tail(C.dlqQueueId), e3Tail];

  // Every row: env reads are recorded, and no request ever names a foreign script.
  const record = (id, calls, reads, kind) => {
    envRecords.push({ id, kind, reads: [...reads] });
    if (calls.some((call) => typeof call.url === "string" && call.url.includes(C.foreignScript))) throw new SelfTestFailure(id);
  };

  const expectLiveOk = async (id, makeWorld, expectedRequests) => {
    const { deps, calls, reads } = liveDeps(makeWorld());
    const out = await cli(["--live"], deps);
    rendered.push(out.stdout, out.stderr);
    record(id, calls, reads, "live");
    if (out.exitCode !== 0 || out.stderr !== "" || out.stdout !== expectedStdout) throw new SelfTestFailure(id);
    if (calls.length !== expectedRequests.length || expectedRequests.some((tail, index) => !checkRequest(calls[index], tail))) throw new SelfTestFailure(id);
    mutations.push(id);
  };

  const expectedReason = (code, reason) => {
    if (reason !== undefined) return reason;
    if (Object.hasOwn(LIVE_REASONS, code)) return LIVE_REASONS[code];
    return OFFLINE_REASONS[code];
  };
  // Runs the CLI once (buffered output), then the same stage directly to
  // capture the thrown diagnostic's message and stack for the redaction scan.
  const expectLiveFail = async (id, makeWorld, code, path, { requests, env = goodEnv, reason, argv = ["--live"], g155Deps = g } = {}) => {
    const want = JSON.stringify({ code, path, reason: expectedReason(code, reason) });
    const { deps, calls, reads } = liveDeps(makeWorld(), env, g155Deps);
    const out = await cli(argv, deps);
    rendered.push(out.stdout, out.stderr);
    record(id, calls, reads, argv.length === 1 && argv[0] === "--live" ? "live" : "usage");
    const exitCode = code === "USAGE" ? 2 : 1;
    if (out.exitCode !== exitCode || out.stdout !== "" || out.stderr !== `${want}\n`) throw new SelfTestFailure(id);
    if (requests !== undefined && calls.length !== requests) throw new SelfTestFailure(id);
    const direct = liveDeps(makeWorld(), env, g155Deps);
    let caught;
    try {
      if (checkArgv(argv) === "live") await runLive(direct.deps);
    } catch (error) {
      caught = error;
    }
    record(id, direct.calls, direct.reads, argv.length === 1 && argv[0] === "--live" ? "live" : "usage");
    if (!isAnyDiagnostic(caught) || JSON.stringify(caught.diagnostic) !== want) throw new SelfTestFailure(id);
    if (Object.keys(caught.diagnostic).join(",") !== "code,path,reason") throw new SelfTestFailure(id);
    rendered.push(JSON.stringify(caught.diagnostic), caught.message, String(caught.stack));
    mutations.push(id);
    return { calls, reads };
  };
  const expectThrows = (id, fn, code, path) => {
    let caught;
    try {
      fn();
    } catch (error) {
      caught = error;
    }
    const want = JSON.stringify({ code, path, reason: expectedReason(code) });
    if (!isAnyDiagnostic(caught) || JSON.stringify(caught.diagnostic) !== want) throw new SelfTestFailure(id);
    rendered.push(JSON.stringify(caught.diagnostic), caught.message, String(caught.stack));
    mutations.push(id);
  };

  // 1. Green. Forced red feeds the same row a stale DLQ consumer.
  await expectLiveOk("green-live", forceFailure ? make(withDlqStale) : baseWorld, greenRequests);
  await expectLiveOk("green-live-paged", pagedWorld, [e1Tail(1), e1Tail(2), e2Tail(C.workQueueId), e2Tail(C.dlqQueueId), e3Tail]);
  await expectLiveOk("green-live-foreign-binding", make((w) => w.settings[W].result.bindings.push({ type: "queue", name: C.foreignBinding, queue_name: C.foreignQueue })), greenRequests);
  await expectLiveOk("green-live-script-alias", make((w) => {
    const row = w.work.result[0];
    delete row.script_name;
    row.script = W;
  }), greenRequests);
  await expectLiveOk("green-live-result-info-absent", make((w) => {
    delete w.work.result_info;
    delete w.dlq.result_info;
  }), greenRequests);
  await expectLiveOk("green-live-dlq-total-pages-1", make((w) => {
    w.dlq.result_info.total_pages = 1;
  }), greenRequests);

  // 2. argv: no env read, no request.
  const usageRows = [
    ["usage-bare", []],
    ["usage-fetch-live", ["--fetch-live"]],
    ["usage-live-self-test", ["--live", "--self-test"]],
    ["usage-remote-snapshot", ["--remote-snapshot", "x"]],
    ["usage-unknown", ["--bogus"]],
    ["usage-live-extra", ["--live", "x"]],
  ];
  for (const [id, argv] of usageRows) {
    const { calls, reads } = await expectLiveFail(id, baseWorld, "USAGE", "argv", { argv, requests: 0 });
    if (calls.length !== 0 || reads.length !== 0) throw new SelfTestFailure(id);
    zeroCallRows.push(id);
  }

  // 3. env: precedence token, account presence, account format; no request.
  const TOKEN = "env/CLOUDFLARE_API_TOKEN";
  const ACCOUNT = "env/CLOUDFLARE_ACCOUNT_ID";
  const envRows = [
    ["env-token-unset", {}, "LIVE_TOKEN_MISSING", TOKEN],
    ["env-token-empty", { CLOUDFLARE_API_TOKEN: "" }, "LIVE_TOKEN_MISSING", TOKEN],
    ["env-token-whitespace", { CLOUDFLARE_API_TOKEN: " \t ", CLOUDFLARE_ACCOUNT_ID: C.account }, "LIVE_TOKEN_MISSING", TOKEN],
    ["env-account-unset", { CLOUDFLARE_API_TOKEN: C.token }, "LIVE_ACCOUNT_MISSING", ACCOUNT],
    ["env-account-empty", { CLOUDFLARE_API_TOKEN: C.token, CLOUDFLARE_ACCOUNT_ID: "" }, "LIVE_ACCOUNT_MISSING", ACCOUNT],
    ["env-account-non-hex", { CLOUDFLARE_API_TOKEN: C.token, CLOUDFLARE_ACCOUNT_ID: "g".repeat(32) }, "LIVE_ACCOUNT_INVALID", ACCOUNT],
    ["env-account-short", { CLOUDFLARE_API_TOKEN: C.token, CLOUDFLARE_ACCOUNT_ID: C.account.slice(1) }, "LIVE_ACCOUNT_INVALID", ACCOUNT],
    ["env-account-uppercase", { CLOUDFLARE_API_TOKEN: C.token, CLOUDFLARE_ACCOUNT_ID: C.account.toUpperCase() }, "LIVE_ACCOUNT_INVALID", ACCOUNT],
  ];
  for (const [id, env, code, path] of envRows) {
    await expectLiveFail(id, baseWorld, code, path, { env, requests: 0 });
    zeroCallRows.push(id);
  }

  // 4. Transport faults per stage.
  const stages = [
    ["e1", "queues", 1],
    ["e2-work", "work-queue/consumers", 2],
    ["e2-dlq", "dlq/consumers", 3],
    ["e3", "producers/scripts/0/settings", 4],
  ];
  const kinds = [
    ["reject", "LIVE_NETWORK"],
    ["redirect", "LIVE_NETWORK"],
    ["302", "LIVE_HTTP", "status-302"],
    ["401", "LIVE_HTTP", "status-401"],
    ["403", "LIVE_HTTP", "status-403"],
    ["500", "LIVE_HTTP", "status-500"],
    ["non-json", "LIVE_SHAPE"],
    ["api-error", "LIVE_API_ERROR"],
  ];
  for (const [stage, path, requests] of stages) {
    for (const [kind, code, reason] of kinds) {
      await expectLiveFail(`transport-${stage}-${kind}`, withFault(stage, kind), code, path, { requests, reason });
    }
  }
  await expectLiveFail("transport-e1-status-fractional", withFault("e1", "status-fractional"), "LIVE_SHAPE", "queues", { requests: 1 });
  await expectLiveFail("transport-e1-status-out-of-range", withFault("e1", "status-out-of-range"), "LIVE_SHAPE", "queues", { requests: 1 });
  await expectLiveFail("transport-e1-text-reject", withFault("e1", "text-reject"), "LIVE_NETWORK", "queues", { requests: 1 });
  await expectLiveFail("transport-e1-body-array", withFault("e1", "body-array"), "LIVE_SHAPE", "queues", { requests: 1 });
  await expectLiveFail("transport-e1-success-absent", withFault("e1", "success-absent"), "LIVE_API_ERROR", "queues", { requests: 1 });
  await expectLiveFail("transport-e1-result-object", make((w) => {
    w.pages[0].result = {};
  }), "LIVE_SHAPE", "queues", { requests: 1 });
  await expectLiveFail("transport-e2-work-result-object", make((w) => {
    w.work.result = {};
  }), "LIVE_SHAPE", "work-queue/consumers", { requests: 2 });
  await expectLiveFail("transport-e3-result-array", make((w) => {
    w.settings[W].result = [];
  }), "LIVE_SHAPE", "producers/scripts/0/settings", { requests: 4 });
  await expectLiveFail("transport-e3-bindings-absent", make((w) => {
    w.settings[W].result = {};
  }), "LIVE_SHAPE", "producers/scripts/0/settings", { requests: 4 });

  // 5. URL safety: remote values are validated before any URL is built.
  const PRODUCERS = "queues/work-queue/producers";
  const scriptRow = (script) => make((w) => setProducers(w, [{ type: "worker", script }]));
  await expectLiveFail("url-script-dotdot", scriptRow(".."), "LIVE_SHAPE", PRODUCERS, { requests: 1 });
  await expectLiveFail("url-script-slash", scriptRow("a/b"), "LIVE_SHAPE", PRODUCERS, { requests: 1 });
  await expectLiveFail("url-script-uppercase", scriptRow("Worker"), "LIVE_SHAPE", PRODUCERS, { requests: 1 });
  await expectLiveFail("url-script-too-long", scriptRow("a".repeat(64)), "LIVE_SHAPE", PRODUCERS, { requests: 1 });
  await expectLiveFail("url-script-foreign-dotdot", make((w) => setProducers(w, [owner(), { type: "worker", script: ".." }])), "LIVE_SHAPE", PRODUCERS, { requests: 1 });
  await expectLiveFail("url-queue-id-short", make((w) => {
    workEntry(w).queue_id = C.workQueueId.slice(1);
  }), "LIVE_SHAPE", "queues", { requests: 1 });
  await expectLiveFail("url-queue-id-uppercase", make((w) => {
    workEntry(w).queue_id = C.workQueueId.toUpperCase();
  }), "LIVE_SHAPE", "queues", { requests: 1 });
  await expectLiveFail("url-queue-id-dlq-slash", make((w) => {
    dlqEntry(w).queue_id = "c159/" + "2".repeat(27);
  }), "LIVE_SHAPE", "queues", { requests: 1 });

  // 6. E1 completeness: shape, then pagination.
  const info = (w) => w.pages[0].result_info;
  const e1Row = async (id, mutate, code, requests = 1, start = baseWorld) => expectLiveFail(id, make(mutate, start), code, "queues", { requests });
  await e1Row("e1-result-info-missing", (w) => delete w.pages[0].result_info, "LIVE_SHAPE");
  await e1Row("e1-total-pages-missing", (w) => delete info(w).total_pages, "LIVE_SHAPE");
  await e1Row("e1-total-pages-string", (w) => (info(w).total_pages = "1"), "LIVE_SHAPE");
  await e1Row("e1-total-count-missing", (w) => delete info(w).total_count, "LIVE_SHAPE");
  await e1Row("e1-page-fractional", (w) => (info(w).page = 1.5), "LIVE_SHAPE");
  await e1Row("e1-entry-not-object", (w) => {
    w.pages[0].result.push(42);
    info(w).count = 4;
    info(w).total_count = 4;
  }, "LIVE_SHAPE");
  await e1Row("e1-entry-name-missing", (w) => delete w.pages[0].result[2].queue_name, "LIVE_SHAPE");
  await e1Row("e1-entry-id-empty", (w) => (w.pages[0].result[2].queue_id = ""), "LIVE_SHAPE");
  await e1Row("e1-page-mismatch", (w) => (info(w).page = 2), "LIVE_PAGINATION");
  await e1Row("e1-per-page-mismatch", (w) => (info(w).per_page = 50), "LIVE_PAGINATION");
  await e1Row("e1-total-pages-zero", (w) => (info(w).total_pages = 0), "LIVE_PAGINATION");
  await e1Row("e1-total-pages-21", (w) => (info(w).total_pages = 21), "LIVE_PAGINATION");
  await e1Row("e1-total-pages-changes", (w) => (w.pages[1].result_info.total_pages = 3), "LIVE_PAGINATION", 2, pagedWorld);
  await e1Row("e1-total-count-changes", (w) => (w.pages[1].result_info.total_count = 103), "LIVE_PAGINATION", 2, pagedWorld);
  await e1Row("e1-short-non-last-page", (w) => {
    const base = w.pages[1].result;
    setPage(w, 0, Array.from({ length: 99 }, (_, i) => otherEntry(i + 1)), { total_pages: 2, total_count: 101 });
    setPage(w, 1, base, { total_pages: 2, total_count: 101 });
  }, "LIVE_PAGINATION", 1, pagedWorld);
  await e1Row("e1-over-100", (w) => {
    const result = [...w.pages[0].result, ...Array.from({ length: 98 }, (_, i) => otherEntry(i + 1))];
    setPage(w, 0, result, { total_pages: 1, total_count: 101 });
  }, "LIVE_PAGINATION");
  await e1Row("e1-collected-short", (w) => (info(w).total_count = 4), "LIVE_PAGINATION");
  await e1Row("e1-repeated-page", (w) => {
    const others = w.pages[0].result;
    setPage(w, 0, others, { total_pages: 2, total_count: 200 });
    setPage(w, 1, others.map((entry) => ({ ...entry })), { total_pages: 2, total_count: 200 });
  }, "LIVE_PAGINATION", 2, pagedWorld);

  // 7. Resolution and the resolved entries' counts.
  const removeEntries = (w, indexes) => {
    w.pages[0].result = w.pages[0].result.filter((_, index) => !indexes.includes(index));
    info(w).count = w.pages[0].result.length;
    info(w).total_count = w.pages[0].result.length;
  };
  await expectLiveFail("work-absent", make((w) => removeEntries(w, [0])), "LIVE_QUEUE_ABSENT", "work-queue", { requests: 1 });
  await expectLiveFail("dlq-absent", make((w) => removeEntries(w, [1])), "LIVE_QUEUE_ABSENT", "dlq", { requests: 1 });
  await expectLiveFail("both-absent", make((w) => removeEntries(w, [0, 1])), "LIVE_QUEUE_ABSENT", "work-queue", { requests: 1 });
  await expectLiveFail("work-duplicate-name", make((w) => {
    w.pages[0].result.push({ ...workEntry(w), queue_id: "c159" + "4".repeat(28) });
    info(w).count = 4;
    info(w).total_count = 4;
  }), "LIVE_SHAPE", "queues", { requests: 1 });
  await expectLiveFail("producers-not-array", make((w) => (workEntry(w).producers = {})), "LIVE_SHAPE", PRODUCERS, { requests: 1 });
  await expectLiveFail("producers-total-missing", make((w) => delete workEntry(w).producers_total_count), "LIVE_SHAPE", PRODUCERS, { requests: 1 });
  await expectLiveFail("producers-total-string", make((w) => (workEntry(w).producers_total_count = "1")), "LIVE_SHAPE", PRODUCERS, { requests: 1 });
  await expectLiveFail("work-consumers-total-missing", make((w) => delete workEntry(w).consumers_total_count), "LIVE_SHAPE", "work-queue/consumers", { requests: 1 });
  await expectLiveFail("dlq-consumers-total-missing", make((w) => delete dlqEntry(w).consumers_total_count), "LIVE_SHAPE", "dlq/consumers", { requests: 1 });
  await expectLiveFail("work-consumers-total-string", make((w) => (workEntry(w).consumers_total_count = "1")), "LIVE_SHAPE", "work-queue/consumers", { requests: 1 });
  await expectLiveFail("producers-short", make((w) => (workEntry(w).producers_total_count = 2)), "LIVE_PAGINATION", PRODUCERS, { requests: 1 });
  await expectLiveFail("producers-long", make((w) => (workEntry(w).producers = [owner(), { type: "r2_bucket", bucket_name: C.bucket }])), "LIVE_PAGINATION", PRODUCERS, { requests: 1 });

  // 8. Producer entries, validated before anything is filtered.
  await expectLiveFail("producer-entry-not-object", make((w) => setProducers(w, [owner(), 42])), "LIVE_SHAPE", PRODUCERS, { requests: 1 });
  await expectLiveFail("producer-entry-type-missing", make((w) => setProducers(w, [{ script: W }])), "LIVE_SHAPE", PRODUCERS, { requests: 1 });
  await expectLiveFail("producer-worker-script-missing", make((w) => setProducers(w, [{ type: "worker" }])), "LIVE_SHAPE", PRODUCERS, { requests: 1 });
  await expectLiveFail("producer-duplicate-script", make((w) => setProducers(w, [owner(), owner()])), "LIVE_SHAPE", PRODUCERS, { requests: 1 });

  // 9. E2 completeness.
  const declaredRow = () => baseWorld().work.result[0];
  await expectLiveFail("e2-work-truncated", make((w) => (workEntry(w).consumers_total_count = 2)), "LIVE_PAGINATION", "work-queue/consumers", { requests: 2 });
  await expectLiveFail("e2-dlq-truncated", make((w) => (dlqEntry(w).consumers_total_count = 1)), "LIVE_PAGINATION", "dlq/consumers", { requests: 3 });
  await expectLiveFail("e2-work-over-100", make((w) => setConsumers(w, "work", Array.from({ length: 101 }, () => declaredRow()))), "LIVE_PAGINATION", "work-queue/consumers", { requests: 2 });
  await expectLiveFail("e2-work-total-pages-2", make((w) => (w.work.result_info.total_pages = 2)), "LIVE_PAGINATION", "work-queue/consumers", { requests: 2 });
  await expectLiveFail("e2-work-total-pages-string", make((w) => (w.work.result_info.total_pages = "1")), "LIVE_SHAPE", "work-queue/consumers", { requests: 2 });
  await expectLiveFail("e2-work-total-pages-0", make((w) => (w.work.result_info.total_pages = 0)), "LIVE_PAGINATION", "work-queue/consumers", { requests: 2 });
  await expectLiveFail("e2-dlq-total-pages-2", make((w) => (w.dlq.result_info.total_pages = 2)), "LIVE_PAGINATION", "dlq/consumers", { requests: 3 });
  await expectLiveFail("e2-dlq-total-pages-negative", make((w) => (w.dlq.result_info.total_pages = -1)), "LIVE_PAGINATION", "dlq/consumers", { requests: 3 });
  await expectLiveFail("e2-work-result-info-array", make((w) => (w.work.result_info = [])), "LIVE_SHAPE", "work-queue/consumers", { requests: 2 });
  await expectLiveFail("e2-work-total-count-mismatch", make((w) => (w.work.result_info.total_count = 2)), "LIVE_PAGINATION", "work-queue/consumers", { requests: 2 });
  await expectLiveFail("e2-dlq-per-page-mismatch", make((w) => (w.dlq.result_info.per_page = 20)), "LIVE_PAGINATION", "dlq/consumers", { requests: 3 });

  // 10. Owner bindings, validated in full before filtering.
  const SETTINGS = "producers/scripts/0/settings";
  const BINDING1 = `${SETTINGS}/bindings/1`;
  const bindingsRow = (bindings) => make((w) => setBindings(w, bindings));
  await expectLiveFail("bindings-not-array", bindingsRow({}), "LIVE_SHAPE", SETTINGS, { requests: 4 });
  await expectLiveFail("bindings-owner-index", make((w) => {
    setProducers(w, [{ type: "r2_bucket", bucket_name: C.bucket }, owner()]);
    setBindings(w, {});
  }), "LIVE_SHAPE", "producers/scripts/1/settings", { requests: 4 });
  await expectLiveFail("bindings-entry-not-object", bindingsRow([validB(), 42]), "LIVE_SHAPE", BINDING1, { requests: 4 });
  await expectLiveFail("bindings-type-missing", bindingsRow([validB(), { name: C.staleBinding, queue_name: PQ }]), "LIVE_SHAPE", BINDING1, { requests: 4 });
  await expectLiveFail("bindings-name-missing", bindingsRow([validB(), { type: "kv_namespace", namespace_id: C.key }]), "LIVE_SHAPE", BINDING1, { requests: 4 });
  await expectLiveFail("bindings-name-empty", bindingsRow([validB(), { type: "d1", name: "", id: C.key }]), "LIVE_SHAPE", BINDING1, { requests: 4 });
  await expectLiveFail("bindings-queue-name-missing", bindingsRow([validB(), { type: "queue", name: C.staleBinding }]), "LIVE_SHAPE", BINDING1, { requests: 4 });
  await expectLiveFail("bindings-duplicate-name", bindingsRow([validB(), { type: "queue", name: B, queue_name: C.foreignQueue }]), "LIVE_SHAPE", BINDING1, { requests: 4 });

  // 11. Reduce shape; every request finishes before reduce.
  await expectLiveFail("consumer-work-not-object", make((w) => (w.work.result = [42])), "LIVE_SHAPE", "work-queue/consumers/0", { requests: 4 });
  await expectLiveFail("consumer-dlq-not-object", make((w) => setConsumers(w, "dlq", [null])), "LIVE_SHAPE", "dlq/consumers/0", { requests: 4 });
  await expectLiveFail("fetch-beats-reduce", make((w) => {
    w.work.result = [42];
    w.faults.e3 = FAULTS.reject;
  }), "LIVE_NETWORK", SETTINGS, { requests: 4 });

  // 12. Producer ownership through the offline producer rules.
  const foreign = () => ({ type: "worker", script: C.foreignScript });
  await expectLiveFail("owner-foreign-only", make((w) => setProducers(w, [foreign()])), "REMOTE_IDENTITY", "producers/0/binding", { requests: 3 });
  await expectLiveFail("owner-plus-foreign", make((w) => setProducers(w, [owner(), foreign()])), "REMOTE_IDENTITY", "producers/1/binding", { requests: 4 });
  await expectLiveFail("owner-plus-r2", make((w) => setProducers(w, [owner(), { type: "r2_bucket", bucket_name: C.bucket }])), "REMOTE_IDENTITY", "producers/1/binding", { requests: 4 });
  await expectLiveFail("owner-no-matching-binding", bindingsRow([{ type: "d1", name: "D1", id: C.key }]), "REMOTE_IDENTITY", "producers/0/binding", { requests: 4 });
  await expectLiveFail("owner-misbound", bindingsRow([{ type: "queue", name: B, queue_name: C.foreignQueue }]), "REMOTE_IDENTITY", "producers/0/binding", { requests: 4 });
  await expectLiveFail("owner-plus-stale", bindingsRow([validB(), { type: "queue", name: C.staleBinding, queue_name: PQ }]), "UNDECLARED_REMOTE", "producers/1", { requests: 4 });
  await expectLiveFail("owner-stale-only", bindingsRow([{ type: "queue", name: C.staleBinding, queue_name: PQ }]), "MISSING_REMOTE", "producers", { requests: 4 });
  await expectLiveFail("producers-empty", make((w) => setProducers(w, [])), "MISSING_REMOTE", "producers", { requests: 3 });

  // 13. Bundle pass-through: the offline consumer rules, codes unchanged.
  await expectLiveFail("dlq-stale-consumer", make(withDlqStale), "UNDECLARED_REMOTE", "dlq/consumers/0", { requests: 4 });
  await expectLiveFail("work-stale-extra", make((w) => setConsumers(w, "work", [declaredRow(), { type: "worker", script_name: C.staleScript, dead_letter_queue: D }])), "UNDECLARED_REMOTE", "work-queue/consumers/1", { requests: 4 });
  await expectLiveFail("work-missing", make((w) => setConsumers(w, "work", [])), "MISSING_REMOTE", "work-queue/consumers", { requests: 4 });
  const FIELD = "work-queue/consumers/0/dead_letter_queue";
  await expectLiveFail("work-dlq-field-id", make((w) => (w.work.result[0].dead_letter_queue = C.dlqQueueId)), "REMOTE_IDENTITY", FIELD, { requests: 4 });
  await expectLiveFail("work-dlq-field-missing", make((w) => delete w.work.result[0].dead_letter_queue), "REMOTE_IDENTITY", FIELD, { requests: 4 });
  await expectLiveFail("work-alias-disagree", make((w) => {
    w.work.result[0].script = W;
    w.work.result[0].script_name = C.staleScript;
  }), "REMOTE_IDENTITY", "work-queue/consumers/0", { requests: 4 });
  await expectLiveFail("work-http-pull", make((w) => setConsumers(w, "work", [declaredRow(), { type: "http_pull", dead_letter_queue: D }])), "UNDECLARED_REMOTE", "work-queue/consumers/1", { requests: 4 });
  await expectLiveFail("bundle-beats-producers", make((w) => {
    withDlqStale(w);
    setBindings(w, [{ type: "queue", name: C.staleBinding, queue_name: PQ }]);
  }), "UNDECLARED_REMOTE", "dlq/consumers/0", { requests: 4 });

  // 14. Composition pass-through: a real composition diagnostic, obtained by
  // letting the offline gate's validateManifest reject a renamed copy.
  const renamed = () => {
    const copy = structuredClone(baseManifest);
    copy.components[0].workerName = "g159-renamed-worker";
    return copy;
  };
  let directComposition;
  try {
    g.validateManifest(renamed(), g.loadMapping());
  } catch (error) {
    directComposition = error;
  }
  if (!isDiagnostic(directComposition) || directComposition instanceof LiveTopologyDiagnostic) throw new SelfTestFailure("composition-pass-through");
  const compositionDiagnostic = directComposition.diagnostic;
  if (compositionDiagnostic.code !== "CARDINALITY" || compositionDiagnostic.path !== "worker.workerName") throw new SelfTestFailure("composition-pass-through");
  await expectLiveFail("composition-pass-through", baseWorld, compositionDiagnostic.code, compositionDiagnostic.path, {
    requests: 0,
    reason: compositionDiagnostic.reason,
    g155Deps: { ...g, loadManifest: renamed },
  });
  zeroCallRows.push("composition-pass-through");

  // 15. Declared producer worker, in process.
  if (declaredProducerWorker(structuredClone(baseManifest)) !== W) throw new SelfTestFailure("declared-worker-base");
  mutations.push("declared-worker-base");
  const producerEdgeIndex = baseManifest.edges.findIndex((edge) => edge.kind === PRODUCER_EDGE_KIND && edge.to === WORK_QUEUE_RESOURCE_ID);
  const manifestWith = (mutate) => () => {
    const copy = structuredClone(baseManifest);
    mutate(copy);
    return declaredProducerWorker(copy);
  };
  expectThrows("declared-worker-missing-component", manifestWith((m) => (m.edges[producerEdgeIndex].from = "missing")), "INTERNAL", "-");
  expectThrows("declared-worker-two", manifestWith((m) => {
    m.components.push({ ...m.components[0], id: "worker-2", workerName: "other-worker" });
    m.edges.push({ ...m.edges[producerEdgeIndex], id: "worker-producer-2", from: "worker-2" });
  }), "INTERNAL", "-");
  expectThrows("declared-worker-bad-name", manifestWith((m) => (m.components[0].workerName = "Bad/Name")), "INTERNAL", "-");
  expectThrows("declared-worker-none", manifestWith((m) => m.edges.splice(producerEdgeIndex, 1)), "INTERNAL", "-");

  // 16. Raw API JSON straight to the offline run fails: reduce is load-bearing.
  const rawText = respond(baseWorld().work);
  expectThrows("raw-json-to-g155", () => run(["--remote-snapshot", "live"], { ...g, readSnapshot: () => rawText }), "REMOTE_SHAPE", "snapshot");

  // Aggregates.
  const allowedReads = new Set(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]);
  const usageIds = new Set(usageRows.map(([id]) => id));
  for (const entry of envRecords) {
    if (usageIds.has(entry.id) && entry.reads.length !== 0) throw new SelfTestFailure("env-exclusivity");
    if (entry.kind === "live" && entry.reads.some((key) => !allowedReads.has(key))) throw new SelfTestFailure("env-exclusivity");
  }
  if (zeroCallRows.length !== 15) throw new SelfTestFailure("env-exclusivity");
  mutations.push("env-exclusivity");

  const text = rendered.join("\n");
  if (Object.values(CANARIES).some((value) => text.includes(value))) throw new SelfTestFailure("redaction");
  mutations.push("redaction");

  selfScan();
  mutations.push("self-scan");

  if (new Set(mutations).size !== mutations.length) throw new SelfTestFailure("mutation-ids");
  return { result: "ok", profileId: PROFILE_ID, mode: "self-test", network: "none", mutations };
}

async function main() {
  const argv = process.argv.slice(2);
  let forceFailure = false;
  try {
    if (checkArgv(argv) === "self-test") forceFailure = process.env.SDT_G159_FORCE_FAILURE === "1";
  } catch {
    // cli reports the usage fault.
  }
  const out = await cli(argv, defaultLiveDeps, { forceFailure });
  process.stdout.write(out.stdout);
  process.stderr.write(out.stderr);
  process.exitCode = out.exitCode;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
