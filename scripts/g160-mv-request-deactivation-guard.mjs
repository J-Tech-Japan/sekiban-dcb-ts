#!/usr/bin/env node
// SDT-G160 static guard for the Workers-honest materialized-view
// request-deactivation route. Behavioral proof lives in
// test/g160-mv-request-deactivation.spec.ts; this guard keeps the route's
// registration, own input arm, dispatcher case, placement, and no-op shape
// from silently regressing. `--root <dir>` lets the mutation runner evaluate
// an owned scratch copy.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(process.argv.includes("--root") ? process.argv[process.argv.indexOf("--root") + 1] : process.cwd());
const read = (path) => readFileSync(resolve(root, path), "utf8");

const actions = read("packages/dcb-runtime/src/mv/MaterializedViewActions.ts");
const compose = read("packages/dcb-cloudflare/src/compose.ts");
const spec = read("test/g160-mv-request-deactivation.spec.ts");
const guide = read("docs/d1-materialized-views.md");

function count(source, needle) {
  return source.split(needle).length - 1;
}

/** Exactly one start anchor and the first end anchor after it; "" otherwise. */
function slice(source, start, end) {
  if (count(source, start) !== 1) return "";
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  if (to < 0) return "";
  return source.slice(from, to);
}

function before(source, first, second) {
  const a = source.indexOf(first);
  const b = source.indexOf(second);
  return a >= 0 && b >= 0 && a < b;
}

function quotedPaths(source, marker) {
  const start = source.indexOf(marker);
  if (start < 0) return [];
  const end = source.indexOf("]", start);
  return [...source.slice(start, end).matchAll(/"(\/[^"]+)"/g)].map((match) => match[1]);
}

const failures = [];
function check(name, ok) {
  if (!ok) failures.push(name);
}

const fnStart = "async function requestDeactivationResponse(";
const caseLine = '      case "request-deactivation":\n        return await requestDeactivationResponse(source, target, serviceId, materializer, nowMs);\n';
const exclusion = 'input: Exclude<ParsedInput, { readonly action: "status" | "received" | "request-deactivation" }>,';
const statusTail = `  let status: MaterializedViewRuntimeStatus | null;
  try {
    status = statusCapability(source) === undefined
      ? null
      : await readMaterializedViewRuntimeStatus(source, target, serviceId, materializer, nowMs);
  } catch {
    status = null;
  }
`;

const methods = slice(actions, "const ACTION_METHODS", "});");
const names = slice(actions, "export type MaterializedViewActionName", ";");
const parsed = slice(actions, "type ParsedInput =", "class InvalidActionRequest");
const parser = slice(actions, "async function parseActionInput(", "function parseForceReverse(");
const handler = slice(actions, "export async function handleMaterializedViewAction", "async function parseActionInput");
const dispatch = slice(handler, "switch (input.action) {", "} finally {");
const fn = slice(actions, fnStart, "async function actionResponse");
const afterClose = slice(actions, "async function closeSource(", "async function actionResponse");
const ensure = slice(actions, "async function ensureStarted", "function actionError");
const received = slice(actions, "async function receivedResponse", "function json(");
const actionBody = slice(actions, "async function actionResponse", "class EnsureStartedUnavailable");

check("route-registration", count(actions, '"request-deactivation": "POST",') === 1
  && methods.includes('"request-deactivation": "POST",')
  && names.includes('| "request-deactivation"')
  && (methods.match(/^\s+(?:"[^"]+"|[A-Za-z]+):/gm) ?? []).length === 8);

check("single-name", !/["\s]deactivate["\s:]/.test(methods)
  && !/actionSegment\s*===\s*"deactivate"/.test(handler)
  && !actions.includes('"deactivate"'));

check("input-arm", parsed.includes('  | { readonly action: "ensure-started" | "refresh" | "status" }\n')
  && parsed.includes('  | { readonly action: "request-deactivation" };')
  && parser.includes('if (action === "ensure-started" || action === "refresh" || action === "request-deactivation") {')
  && parser.includes('    if (body.length > 0) {\n      const value = parseObject(body);\n      if (Object.keys(value).length !== 0) throw new InvalidActionRequest();\n    }\n')
  && parser.includes('return action === "request-deactivation" ? { action: "request-deactivation" } : { action };'));

check("action-exclusion", actionBody.includes(exclusion) && count(actions, exclusion) === 1);

check("dispatcher-case", count(dispatch, caseLine) === 1
  && before(dispatch, caseLine, "      default:\n")
  && before(dispatch, '      case "received":', caseLine)
  && count(actions, "requestDeactivationResponse(") === 2);

check("placement", fn.length > 0
  && afterClose.includes(fnStart)
  && before(actions, "async function closeSource(", fnStart)
  && before(actions, fnStart, "async function actionResponse(")
  // Immediately after closeSource: no other function declaration in between.
  && (slice(actions, "async function closeSource(", fnStart).match(/\bfunction\s+\w+\s*\(/g) ?? []).length === 1
  // Immediately before actionResponse: the slice declares only this function.
  && (fn.match(/\bfunction\s+\w+\s*\(/g) ?? []).length === 1
  && ensure.length > 0 && !ensure.includes("requestDeactivation")
  && received.length > 0 && !received.includes("requestDeactivation")
  && !actionBody.includes("requestDeactivation"));

const forbidden = [
  "MaterializedViewCatchUpRuntime",
  ".follow(",
  ".build(",
  ".rebuild(",
  ".promote(",
  ".forceReverse(",
  "upsertProjectionStatusHeartbeat",
  "publish",
  ".prepare(",
  ".batch(",
  ".exec(",
  ".database",
  "unsupported(",
  "actionError(",
];
check("no-side-effects", fn.length > 0 && forbidden.every((token) => !fn.includes(token)));

check("result-null", fn.includes(statusTail)
  && fn.includes("  return json(200, { result: null, status });\n")
  && count(fn, "return ") === 1
  && count(fn, "json(") === 1
  && !/status\s*:\s*\{|\.\.\.status|started\s*:/.test(fn));

const serialized = quotedPaths(compose, "export const SERIALIZED_PATHS");
check("serialized-paths", serialized.length === 7 && serialized.every((route) => !route.includes("materialized-views")));

check("behavioral-oracles", spec.includes("function writeRejectingD1")
  && spec.includes("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  && spec.includes("expect(await activeRows(service, view.id)).toEqual([]);")
  && spec.includes("expect(traversal.filter((since) => since === savedLastSuid).length).toBeGreaterThanOrEqual(1);")
  && spec.includes("expect(applied).toEqual([e4.eventId, e5.eventId]);")
  && spec.includes("expect(log.filter(isMutating)).toEqual([]);")
  && spec.includes("nowMs: () => FIXED_NOW_MS,")
  && spec.includes("createCloudflareOnlyRuntimeWorker"));

check("guide", !guide.includes("Request-driven deactivation is not offered.")
  && count(guide, "\n## Request deactivation\n") === 1
  && guide.includes("[Request deactivation](#request-deactivation) exists but does not stop,"));

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log("g160 materialized-view request-deactivation guard passed");
