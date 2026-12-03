#!/usr/bin/env node
// SDT-G160 mutation runner. Each mutant edits an owned scratch copy of the
// tree at anchors that must match exactly once. Every scratch copy is then
// measured by four oracles: the static guards (g160, plus g151 for the shared
// serialized-paths check), a TypeScript type check of the scratch tree, and
// the focused spec run in the Workers vitest pool. Each mutant names the
// oracles that must kill it; the runner fails when a mutant survives, when a
// named oracle does not fire, or when an asserted survivor fails. It reports
// every oracle that actually fired.
//
// `--self-test` verifies anchors and runs the unchanged control through every
// oracle (it must be green). The shipped MaterializedViewCatchUp.ts is never
// edited: M13 patches only its scratch copy.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SPEC = "test/g160-mv-request-deactivation.spec.ts";
const files = {
  actions: "packages/dcb-runtime/src/mv/MaterializedViewActions.ts",
  catchUp: "packages/dcb-runtime/src/mv/MaterializedViewCatchUp.ts",
  compose: "packages/dcb-cloudflare/src/compose.ts",
};
const guards = {
  g160: "scripts/g160-mv-request-deactivation-guard.mjs",
  g151: "scripts/g151-mv-actions-guard.mjs",
};

const fnOpen = `  nowMs: number,
): Promise<Response> {
  let status: MaterializedViewRuntimeStatus | null;
`;
const inFunction = (code) => ({ file: "actions", from: fnOpen, to: `  nowMs: number,\n): Promise<Response> {\n${code}  let status: MaterializedViewRuntimeStatus | null;\n` });
const rawHandle = "(target as unknown as { database: D1Database }).database";

// expect: oracles that must fire. survive: oracles that must stay green.
// Oracle names: "tsc", "guard:<guard>:<check>", "spec:<case>".
const mutants = [
  {
    id: "M1",
    label: "dispatcher-case-removed",
    edits: [{
      file: "actions",
      from: '      case "request-deactivation":\n        return await requestDeactivationResponse(source, target, serviceId, materializer, nowMs);\n',
      to: "",
    }],
    expect: ["tsc", "guard:g160:dispatcher-case"],
    note: "spec: survives, expected (the fallthrough constructs a runtime but calls nothing and answers the same body)",
  },
  {
    id: "M2",
    label: "calls-runtime-follow",
    edits: [inFunction('  await new MaterializedViewCatchUpRuntime(source, target, { publicationActivationId: "operator" }).follow(serviceId, materializer, nowMs).catch(() => undefined);\n')],
    expect: ["guard:g160:no-side-effects"],
    note: "spec zero-write case fires only if follow writes with no new events; actual recorded",
  },
  {
    id: "M3",
    label: "builds-when-not-started",
    edits: [inFunction("  if (await target.readActive(serviceId, materializer.id) === undefined) {\n    await new MaterializedViewCatchUpRuntime(source, target).build(serviceId, materializer, nowMs).catch(() => undefined);\n  }\n")],
    expect: ["spec:5", "guard:g160:no-side-effects"],
  },
  {
    id: "M4",
    label: "upserts-heartbeat",
    edits: [inFunction(`  const capability = statusCapability(source);
  if (capability !== undefined) {
    const identity = mvProjectionStatusIdentity(materializer.id, materializer.version);
    const current = await capability.readProjectionStatusHeartbeat(serviceId, identity.projectorName, identity.projectorVersion, PROJECTION_STATUS_CLUSTER_ID);
    if (current !== undefined) {
      await capability.upsertProjectionStatusHeartbeat({ ...current, sequence: current.sequence + 1, recordedAt: nowMs }, current.sequence).catch(() => undefined);
    }
  }
`)],
    expect: ["spec:3a", "guard:g160:no-side-effects"],
  },
  {
    id: "M5",
    label: "identical-value-update-raw-handle",
    edits: [inFunction(`  await ${rawHandle}.prepare("UPDATE mv_active_generations SET generation = generation WHERE service_id = ? AND view_id = ?").bind(serviceId, materializer.id).run();\n`)],
    expect: ["spec:3a", "guard:g160:no-side-effects"],
    survive: ["spec:3b"],
  },
  {
    id: "M6",
    label: "identical-value-batch",
    edits: [inFunction(`  await ${rawHandle}.batch([${rawHandle}.prepare("UPDATE mv_active_generations SET generation = generation WHERE service_id = ? AND view_id = ?").bind(serviceId, materializer.id)]);\n`)],
    expect: ["spec:3a", "guard:g160:no-side-effects"],
  },
  {
    id: "M7",
    label: "accepts-non-empty-body",
    edits: [{ file: "actions", from: "    if (body.length > 0) {\n", to: '    if (body.length > 0 && action !== "request-deactivation") {\n' }],
    expect: ["spec:2"],
  },
  {
    id: "M8",
    label: "registered-as-get",
    edits: [{ file: "actions", from: '  "request-deactivation": "POST",\n', to: '  "request-deactivation": "GET",\n' }],
    expect: ["spec:2", "guard:g160:route-registration"],
  },
  {
    id: "M9",
    label: "skips-registry-lookup",
    edits: [{
      file: "actions",
      from: "  if (materializer === undefined) return notFound();\n",
      to: '  if (materializer === undefined && action !== "request-deactivation") return notFound();\n',
    }],
    expect: ["spec:2"],
  },
  {
    id: "M10",
    label: "501-without-status-capability",
    edits: [inFunction("  if (statusCapability(source) === undefined) return unsupported();\n")],
    expect: ["spec:9"],
  },
  {
    id: "M11",
    label: "overrides-status-started",
    edits: [{
      file: "actions",
      from: "  return json(200, { result: null, status });\n",
      to: "  return json(200, { result: null, status: status === null ? null : { ...status, started: false } });\n",
    }],
    expect: ["spec:4"],
  },
  {
    id: "M12",
    label: "serialized-paths",
    edits: [{
      file: "compose",
      from: '  "/api/sekiban/serialized/projection-status",\n',
      to: '  "/api/sekiban/serialized/projection-status",\n  "/operator/materialized-views",\n',
    }],
    expect: ["guard:g151:serialized-paths", "guard:g160:serialized-paths"],
  },
  {
    id: "M13",
    label: "scratch-only-traversal-from-empty",
    edits: [{
      file: "catchUp",
      from: "      const sourceEvents = await this.source.readAllEvents(serviceId, instance.lastSuid);\n",
      to: '      const sourceEvents = await this.source.readAllEvents(serviceId, "");\n',
    }],
    expect: ["spec:7"],
    note: "expected assertion: refresh failed (status 200 asserted first), not reapplied ids",
  },
  {
    id: "M14",
    label: "resets-checkpoint-durably",
    edits: [inFunction(`  await ${rawHandle}.prepare("UPDATE mv_instances SET last_suid = '' WHERE service_id = ? AND view_id = ? AND status = 'active'").bind(serviceId, materializer.id).run();\n`)],
    expect: ["spec:3a", "spec:3b", "spec:7"],
  },
  {
    id: "M15",
    label: "aliased-as-deactivate",
    edits: [
      { file: "actions", from: '  "request-deactivation": "POST",\n', to: '  "request-deactivation": "POST",\n  deactivate: "POST",\n' },
      {
        file: "actions",
        from: "  const action = actionSegment as MaterializedViewActionName;\n",
        to: '  const action = (actionSegment === "deactivate" ? "request-deactivation" : actionSegment) as MaterializedViewActionName;\n',
      },
    ],
    expect: ["spec:2"],
  },
];

function count(source, anchor) {
  return source.split(anchor).length - 1;
}

function verifyAnchors() {
  const problems = [];
  for (const mutant of mutants) {
    let sources = Object.fromEntries(Object.entries(files).map(([key, relative]) => [key, readFileSync(join(root, relative), "utf8")]));
    for (const edit of mutant.edits) {
      const matches = count(sources[edit.file], edit.from);
      if (matches !== 1) problems.push(`anchor ${mutant.id} ${mutant.label} matched ${matches} times in ${files[edit.file]}`);
      else sources = { ...sources, [edit.file]: sources[edit.file].replace(edit.from, edit.to) };
    }
  }
  return problems;
}

function trackedFiles() {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter((path) => path.length > 0 && existsSync(join(root, path)));
}

const owned = [];
function scratchTree(prefix, paths) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  owned.push(directory);
  for (const relative of paths) {
    const destination = join(directory, relative);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(root, relative), destination);
  }
  // Dependencies are read-only inputs shared with the repository checkout;
  // workspace package links resolve to the unmodified checkout packages,
  // which no mutant edits.
  symlinkSync(join(root, "node_modules"), join(directory, "node_modules"), "dir");
  return directory;
}

function applyEdits(directory, mutant) {
  for (const edit of mutant.edits) {
    const path = join(directory, files[edit.file]);
    const source = readFileSync(path, "utf8");
    if (count(source, edit.from) !== 1) throw new Error(`anchor vanished for ${mutant.id} ${mutant.label}`);
    writeFileSync(path, source.replace(edit.from, edit.to));
  }
}

function runGuards(directory) {
  const fired = [];
  for (const [name, script] of Object.entries(guards)) {
    const result = spawnSync(process.execPath, [join(root, script), "--root", directory], { encoding: "utf8" });
    if (result.status === 0) continue;
    const checks = [...`${result.stdout}\n${result.stderr}`.matchAll(/^FAIL (\S+)$/gm)].map((match) => match[1]);
    if (checks.length === 0) fired.push(`guard:${name}:<crash>`);
    for (const check of checks) fired.push(`guard:${name}:${check}`);
  }
  return fired;
}

let tscMode = "tsc";
function runTsc(directory) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(npm, ["exec", "--", "tsc", "-p", join(directory, "tsconfig.json"), "--noEmit"], {
    cwd: root,
    encoding: "utf8",
    env: process.env,
  });
  if (result.error !== undefined) {
    tscMode = "unavailable";
    return { ran: false, fired: false, output: String(result.error) };
  }
  return { ran: true, fired: result.status !== 0, output: `${result.stdout}\n${result.stderr}` };
}

function runSpec(directory) {
  const report = join(directory, "g160-vitest-report.json");
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(npm, [
    "exec", "--", "vitest", "run", "--config", "vitest.config.ts", "--maxWorkers=1", "--no-file-parallelism",
    "--reporter=json", `--outputFile=${report}`, SPEC,
  ], { cwd: directory, encoding: "utf8", env: process.env, timeout: 600_000 });
  if (!existsSync(report)) {
    return { failed: ["spec:<no-report>"], passed: [], output: `${result.stdout}\n${result.stderr}` };
  }
  const parsed = JSON.parse(readFileSync(report, "utf8"));
  const failed = new Set();
  const passed = new Set();
  let total = 0;
  for (const file of parsed.testResults ?? []) {
    for (const assertion of file.assertionResults ?? []) {
      total += 1;
      const tag = /^\[(\w+)\]/.exec(assertion.title)?.[1] ?? assertion.title;
      if (assertion.status === "passed") passed.add(`spec:${tag}`);
      else failed.add(`spec:${tag}`);
    }
  }
  if (total === 0) failed.add("spec:<no-tests>");
  // A case is passed only when every test carrying its tag passed.
  for (const tag of failed) passed.delete(tag);
  return { failed: [...failed].sort(), passed: [...passed].sort(), messages: failureMessages(parsed) };
}

function failureMessages(parsed) {
  const out = [];
  for (const file of parsed.testResults ?? []) {
    for (const assertion of file.assertionResults ?? []) {
      if (assertion.status === "passed") continue;
      const first = String((assertion.failureMessages ?? [])[0] ?? "").split("\n")[0];
      out.push(`${/^\[(\w+)\]/.exec(assertion.title)?.[1] ?? assertion.title}: ${first.slice(0, 160)}`);
    }
  }
  return out;
}

function measure(directory) {
  const guardFired = runGuards(directory);
  const tsc = runTsc(directory);
  const spec = runSpec(directory);
  const fired = [...guardFired, ...(tsc.fired ? ["tsc"] : []), ...spec.failed];
  return { fired, guardFired, tsc, spec };
}

const anchorProblems = verifyAnchors();
if (anchorProblems.length > 0) {
  for (const problem of anchorProblems) console.error(problem);
  process.exit(1);
}
const selfTest = process.argv.includes("--self-test");
console.log(`g160 mutation anchors passed (${mutants.length} mutants)`);

let exitCode = 0;
const rows = [];
try {
  const paths = trackedFiles();
  for (const required of [...Object.values(files), ...Object.values(guards), SPEC, "tsconfig.json", "vitest.config.ts", "wrangler.jsonc"]) {
    if (!paths.includes(required)) throw new Error(`scratch tree would miss ${required}`);
  }
  const control = measure(scratchTree("g160-control-", paths));
  if (control.fired.length > 0 || !control.tsc.ran) {
    console.error(control.tsc.output);
    for (const message of control.spec.messages ?? []) console.error(message);
    throw new Error(`unchanged control is not green: ${control.fired.join(", ") || "tsc not run"}`);
  }
  console.log(`control green: guards g160+g151 pass, tsc pass, spec ${control.spec.passed.length} cases pass`);
  if (!selfTest) {
    for (const mutant of mutants) {
      const directory = scratchTree(`g160-${mutant.id.toLowerCase()}-`, paths);
      applyEdits(directory, mutant);
      const result = measure(directory);
      const missing = mutant.expect.filter((oracle) => !result.fired.includes(oracle));
      const brokenSurvivors = (mutant.survive ?? []).filter((oracle) => !result.spec.passed.includes(oracle));
      const killed = result.fired.length > 0;
      const tscNote = mutant.expect.includes("tsc") && !result.tsc.ran ? " (killed by guard only; tsc not run)" : "";
      rows.push({ mutant, result, missing, brokenSurvivors });
      const line = `${mutant.id} ${mutant.label}: ${killed ? "killed" : "SURVIVED"}; fired [${result.fired.join(", ")}]`
        + `; expected [${mutant.expect.join(", ")}]`
        + (mutant.survive === undefined ? "" : `; asserted survivors [${mutant.survive.join(", ")}] ${brokenSurvivors.length === 0 ? "passed" : "FAILED"}`)
        + (mutant.id === "M1" ? `; spec: ${result.spec.failed.length === 0 ? "survives, expected" : `killed unexpectedly by ${result.spec.failed.join(", ")}`}` : "")
        + tscNote
        + (mutant.note === undefined ? "" : `; note: ${mutant.note}`);
      console.log(line);
      if (mutant.id === "M13" || result.spec.failed.length > 0) {
        for (const message of result.spec.messages ?? []) console.log(`    ${mutant.id} ${message}`);
      }
      if (!killed) throw new Error(`mutant ${mutant.id} ${mutant.label} survived`);
      if (missing.length > 0 && !(tscNote && missing.every((oracle) => oracle === "tsc"))) {
        throw new Error(`mutant ${mutant.id} ${mutant.label}: named oracle(s) did not fire: ${missing.join(", ")}`);
      }
      if (brokenSurvivors.length > 0) {
        throw new Error(`mutant ${mutant.id} ${mutant.label}: asserted survivor(s) failed: ${brokenSurvivors.join(", ")}`);
      }
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  exitCode = 1;
} finally {
  for (const directory of owned) rmSync(directory, { recursive: true, force: true });
}
if (exitCode !== 0) process.exit(exitCode);
if (selfTest) {
  console.log(`g160 mutation runner self-test passed (control green; tsc mode: ${tscMode})`);
} else {
  console.log(`g160 materialized-view request-deactivation mutation runner passed (${rows.length}/${mutants.length} killed with named oracles; tsc mode: ${tscMode})`);
}
