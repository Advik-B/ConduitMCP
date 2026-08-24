#!/usr/bin/env bun
// Phase 22 live acceptance runner: the property hint the reflection surface
// used to drop.
//
// What this proves:
//
// gd_classdb read `type` and `class_name` off a member dictionary and nothing
// else, so `Array[RDUniform]` and a bare `Array` were the same answer on the
// wire. The element class lives in the argument's property hint, which no op
// surfaced. Phase 20 recorded that as a gap after the compute chain turned out
// not to need it; nothing is unblocked here, discoverability is. The same drop
// hid more than element classes: an enum's value list and a range's bounds ride
// in the same field, so `properties` reported `process_mode: int` while the
// engine knew the five names it accepts.
//
// The checks are built to fail against an agreeable implementation. A bug that
// appended an element class unconditionally, or that read `hint_string` off a
// RANGE hint and called it one, passes any positive-only test -- so the sweep
// asserts both populations are non-empty (some args carry an element class,
// some bare `Array` args carry none) and that no ARRAY_TYPE hint sits on a
// non-array value. `Object.connect` is the shape control: every one of its
// arguments must come back with exactly the keys it had before this phase,
// which is what makes the change additive rather than a reshape.
//
// Two checks pin the split the api-gaps note rests on: no method argument or
// return may carry the editor's nested `24/17:CompositorEffect` encoding, and
// the one property that does must arrive with it intact. Asserting only the
// first would pass against a handler that flattened the nested form on its way
// out, which is the rewrite this phase deliberately did not do.
//
// The last check is the strongest and the only conditional one. The class
// reference already writes `Array[RDUniform]` in its own notation, so the
// runner parses the RST and compares the engine's answer against the docs
// rather than against this implementation's output -- two independent
// observations of one fact, the pattern phase 21 used. It needs the offline
// docs corpus, so it is skipped (and says so) when CONDUIT_GODOT_DOCS does not
// resolve, because ci:phases runs where there is no corpus. That is why this
// runner imports from scripts/coverage/ where the others import from
// broker/src/: the docs root is audit tooling, and the rule about it is that
// the broker may never read it, which a test runner is not.
//
// The editor half runs with --disable-eval for the reason phase 19's does: with
// gd_editor_eval registered an agent could read ClassDB directly and every
// check here would pass whether or not any of this code existed.
//
// Headless, one editor, no game and no display, so this runner belongs in
// ci:phases.
//
// Run with `bun tests/evals/phase22_classdb_hints.ts` (needs GODOT_BIN).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mkdirSync, rmSync } from "node:fs";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { resolveDocsRoot } from "../../scripts/coverage/docs-root.ts";
import { conduitEnv, endpointKey, godotCommand, killTree, repoRoot, resolveGodot, runtimeDir, waitForEditor } from "./harness.ts";

const RUNTIME_DIR = runtimeDir("p22");

/**
 * Classes the sweep reads, chosen so both populations are represented: the
 * rendering device is where typed-array arguments cluster, Object is where the
 * unhinted ones do, and ArrayMesh carries the one hint 4.7.1 does not publish.
 */
const SWEEP_CLASSES = [
  "RenderingDevice",
  "Node",
  "Object",
  "Control",
  "Area2D",
  "Sprite2D",
  "ArrayMesh",
  "GLTFDocument",
  "Compositor",
  "TileMapLayer",
];

/** Classes the docs cross-check compares, both of which declare Array[X]. */
const DOCS_CLASSES = ["RenderingDevice", "Node"];

interface Check {
  name: string;
  pass: boolean;
  detail: string;
}

const checks: Check[] = [];
function record(name: string, pass: boolean, detail: string): void {
  checks.push({ name, pass, detail });
  console.log(`  [${pass ? "PASS" : "FAIL"}] ${name}: ${detail}`);
}

async function run(cmd: string[], cwd: string): Promise<number> {
  return Bun.spawn(cmd, { cwd, stdout: "inherit", stderr: "inherit" }).exited;
}

interface ToolResult {
  content: { type: string; text?: string }[];
  isError?: boolean;
}

async function callJson(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = (await client.callTool({ name, arguments: args })) as ToolResult;
  const text = result.content.find((c) => c.type === "text")?.text ?? "";
  if (result.isError) {
    throw new Error(`${name} failed: ${text}`);
  }
  return JSON.parse(text);
}

async function connectBroker(rtDir: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: "bun",
    args: [join(repoRoot, "broker", "src", "index.ts"), "--disable-eval"],
    env: conduitEnv(rtDir),
  });
  const client = new Client({ name: "phase22-acceptance", version: "0.7.3" });
  await client.connect(transport);
  return client;
}

interface Member {
  name: string;
  type?: string;
  hint?: string;
  hint_string?: string;
  return_type?: string;
  return_hint?: string;
  return_hint_string?: string;
  args?: Member[];
}

/** One page is enough for every class here; the limit is asserted, not assumed. */
async function members(client: Client, op: string, cls: string): Promise<Member[]> {
  const page = await callJson(client, "gd_classdb", { op, class: cls, no_inheritance: true, limit: 500 });
  if (page.has_more) {
    throw new Error(`${op} on ${cls} paginated at 500; the sweep would be reading a partial class`);
  }
  return page.items ?? [];
}

function findMember(list: Member[], name: string): Member | undefined {
  return list.find((m) => m.name === name);
}

/**
 * The editor's nested element encoding, `<type>/<hint>:<hint_string>`, against
 * a bare class or type name. Properties use both forms and method signatures
 * use only the bare one, which is a split the checks below pin rather than
 * assume.
 */
function isNested(hintString: string | undefined): boolean {
  return hintString !== undefined && (hintString.includes("/") || hintString.includes(":"));
}

/**
 * The premise. With gd_editor_eval registered an agent reads ClassDB directly
 * and none of the checks below say anything about the tool surface.
 */
async function assertEvalIsGone(client: Client): Promise<void> {
  const names = (await client.listTools()).tools.map((t) => t.name);
  const evals = names.filter((n) => n === "gd_game_eval" || n === "gd_editor_eval");
  record("eval_disabled", evals.length === 0, `--disable-eval left no eval tools registered (${names.length} tools)`);
}

/** The two members the coverage matrix's Next section named by name. */
async function namedGapChecks(client: Client): Promise<void> {
  const rd = await members(client, "methods", "RenderingDevice");

  const uniforms = findMember(findMember(rd, "uniform_set_create")?.args ?? [], "uniforms");
  record(
    "uniform_set_create_names_its_element_class",
    uniforms?.type === "Array" && uniforms?.hint === "ARRAY_TYPE" && uniforms?.hint_string === "RDUniform",
    `uniform_set_create(uniforms) = ${JSON.stringify(uniforms)}`,
  );

  const constants = findMember(findMember(rd, "compute_pipeline_create")?.args ?? [], "specialization_constants");
  record(
    "specialization_constants_names_its_element_class",
    constants?.hint === "ARRAY_TYPE" && constants?.hint_string === "RDPipelineSpecializationConstant",
    `compute_pipeline_create(specialization_constants) = ${JSON.stringify(constants)}`,
  );
}

/**
 * The negative half. Without these two, an implementation that decorated every
 * Array, or that reshaped entries that have nothing to add, would pass.
 */
async function controlChecks(client: Client): Promise<void> {
  const object = await members(client, "methods", "Object");

  const bare = findMember(findMember(object, "callv")?.args ?? [], "arg_array");
  record(
    "a_bare_array_argument_gains_no_hint",
    bare?.type === "Array" && bare?.hint === undefined && bare?.hint_string === undefined,
    `Object.callv(arg_array) = ${JSON.stringify(bare)}`,
  );

  const connectArgs = findMember(object, "connect")?.args ?? [];
  const unchanged =
    connectArgs.length === 3 &&
    connectArgs.every((arg) => JSON.stringify(Object.keys(arg).sort()) === JSON.stringify(["name", "type"]));
  record(
    "an_unhinted_argument_keeps_its_old_shape",
    unchanged,
    `Object.connect args carry exactly {name, type}: ${JSON.stringify(connectArgs)}`,
  );
}

/** Returns, properties, and signals read the same hint through the same reader. */
async function otherMemberKindChecks(client: Client): Promise<void> {
  const node = await members(client, "methods", "Node");
  const children = findMember(node, "get_children");
  record(
    "a_return_names_its_element_class",
    children?.return_type === "Array" && children?.return_hint === "ARRAY_TYPE" && children?.return_hint_string === "Node",
    `Node.get_children returns ${JSON.stringify({
      return_type: children?.return_type,
      return_hint: children?.return_hint,
      return_hint_string: children?.return_hint_string,
    })}`,
  );

  const nodeProps = await members(client, "properties", "Node");
  const processMode = findMember(nodeProps, "process_mode");
  const values = (processMode?.hint_string ?? "").split(",");
  record(
    "an_enum_property_lists_its_values",
    processMode?.type === "int" && processMode?.hint === "ENUM" && values.includes("Inherit") && values.includes("Disabled"),
    `Node.process_mode = ${JSON.stringify(processMode)}`,
  );

  const spriteProps = await members(client, "properties", "Sprite2D");
  const hframes = findMember(spriteProps, "hframes");
  record(
    "a_range_property_reports_its_bounds",
    hframes?.hint === "RANGE" && /^\d+,\d+,\d+$/.test(hframes?.hint_string ?? ""),
    `Sprite2D.hframes = ${JSON.stringify(hframes)}`,
  );

  // The other half of the split the sweep pins on methods, and the only check
  // covering the five properties phase 22 leaves as its own note: the nested
  // form has to arrive exactly as the engine wrote it, not silently flattened
  // into something that looks bare.
  const compositor = await members(client, "properties", "Compositor");
  const effects = findMember(compositor, "compositor_effects");
  record(
    "a_nested_property_encoding_is_passed_through_verbatim",
    effects?.hint === "ARRAY_TYPE" && effects?.hint_string === "24/17:CompositorEffect",
    `Compositor.compositor_effects = ${JSON.stringify(effects)}`,
  );

  const areaSignals = await members(client, "signals", "Area2D");
  const body = findMember(findMember(areaSignals, "body_entered")?.args ?? [], "body");
  record(
    "a_signal_argument_reads_the_same_hint",
    body?.hint === "RESOURCE_TYPE" && body?.hint_string === "Node2D",
    `Area2D::body_entered(body) = ${JSON.stringify(body)}`,
  );
}

/**
 * The adversarial half, and the reason this runner sweeps rather than picking.
 * Both populations have to exist, every ARRAY_TYPE has to sit on an Array, and
 * a hint name has to be one the engine publishes.
 */
async function sweepChecks(client: Client): Promise<void> {
  let hintedArrays = 0;
  let bareArrays = 0;
  const arrayHintOnNonArray: string[] = [];
  const unpublished: string[] = [];
  const nested: string[] = [];

  for (const cls of SWEEP_CLASSES) {
    const methods = await members(client, "methods", cls);
    for (const method of methods) {
      const entries: Member[] = [...(method.args ?? [])];
      if (method.return_type !== undefined) {
        entries.push({
          name: `${method.name}:return`,
          type: method.return_type,
          hint: method.return_hint,
          hint_string: method.return_hint_string,
        });
      }
      for (const entry of entries) {
        const where = `${cls}.${method.name}(${entry.name})`;
        if (entry.hint === "ARRAY_TYPE") {
          hintedArrays += 1;
          if (entry.type !== "Array") arrayHintOnNonArray.push(`${where} type=${entry.type}`);
          if (isNested(entry.hint_string)) nested.push(`${where} ${entry.hint_string}`);
        } else if (entry.type === "Array" && entry.hint === undefined) {
          bareArrays += 1;
        }
        if (entry.hint?.startsWith("UNKNOWN_")) unpublished.push(`${where} ${entry.hint}`);
      }
    }
  }

  record(
    "both_populations_are_non_empty",
    hintedArrays > 0 && bareArrays > 0,
    `${hintedArrays} argument(s)/return(s) name an element class, ${bareArrays} bare Array(s) name none, across ${SWEEP_CLASSES.length} classes`,
  );
  record(
    "no_array_hint_sits_on_a_non_array",
    arrayHintOnNonArray.length === 0,
    arrayHintOnNonArray.length === 0 ? "every ARRAY_TYPE hint is on a value typed Array" : arrayHintOnNonArray.join("; "),
  );
  record(
    "method_hints_are_all_published_by_the_engine",
    unpublished.length === 0,
    unpublished.length === 0
      ? "no method argument or return reported an ordinal 4.7.1 does not name"
      : `unpublished ordinals reached the surface: ${unpublished.join("; ")}`,
  );
  record(
    "no_method_argument_nests_its_element_class",
    nested.length === 0,
    nested.length === 0
      ? `all ${hintedArrays} element class(es) on methods are bare names, not the editor's nested form`
      : `nested forms reached a method signature: ${nested.join("; ")}`,
  );
}

/** `:ref:`Array<class_Array>`\[...\]` and friends into `Array[...]`. */
function plainText(rst: string): string {
  return rst.replace(/:ref:`([^<`]*)<[^>`]*>`/g, "$1").replace(/\\/g, "");
}

interface DocsClaim {
  method: string;
  /** The parameter name, or null for the return value. */
  param: string | null;
  element: string;
}

/**
 * Element classes the class reference states, read off the detail signatures.
 * The summary tables name the same methods without the `**bold**` markers, so
 * matching on those selects the detail sections only.
 */
function docsClaims(root: string, cls: string): DocsClaim[] {
  const file = join(root, "_sources", "classes", `class_${cls.toLowerCase()}.rst.txt`);
  const claims: DocsClaim[] = [];
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = plainText(raw);
    const signature = /\*\*(\w+)\*\*\s*\(/.exec(line);
    if (!signature?.[1]) continue;
    const method = signature[1];
    // Parameters, wherever they sit in the list; matching the pattern directly
    // avoids splitting on commas, which default values like Vector2(0, 0) break.
    for (const match of line.matchAll(/(\w+):\s*Array\[(\w+)\]/g)) {
      claims.push({ method, param: match[1] as string, element: match[2] as string });
    }
    const returns = /^\s*Array\[(\w+)\]\s*\*\*\w+\*\*\s*\(/.exec(line);
    if (returns?.[1]) claims.push({ method, param: null, element: returns[1] });
  }
  return claims;
}

/**
 * The strongest check here: the engine's answer against the engine's own
 * published notation, rather than against this implementation.
 */
async function docsCrossCheck(client: Client): Promise<void> {
  let root: string;
  try {
    root = resolveDocsRoot();
  } catch (error) {
    record(
      "the_surface_agrees_with_the_class_reference",
      true,
      `skipped: no docs corpus (${(error as Error).message}). Set CONDUIT_GODOT_DOCS to run it.`,
    );
    return;
  }

  const disagreements: string[] = [];
  let compared = 0;
  for (const cls of DOCS_CLASSES) {
    const methods = await members(client, "methods", cls);
    for (const claim of docsClaims(root, cls)) {
      const method = findMember(methods, claim.method);
      if (!method) continue;
      const actual =
        claim.param === null ? method.return_hint_string : findMember(method.args ?? [], claim.param)?.hint_string;
      if (actual === undefined && claim.param !== null && !findMember(method.args ?? [], claim.param)) continue;
      compared += 1;
      if (actual !== claim.element) {
        disagreements.push(`${cls}.${claim.method}(${claim.param ?? "return"}): docs say ${claim.element}, tool says ${actual}`);
      }
    }
  }

  record(
    "the_surface_agrees_with_the_class_reference",
    compared > 0 && disagreements.length === 0,
    disagreements.length === 0
      ? `${compared} element class(es) in the class reference match the tool surface`
      : disagreements.join("; "),
  );
}

async function main(): Promise<void> {
  const godot = resolveGodot();
  console.log(`Godot: ${godot}`);
  console.log(`Runtime dir: ${RUNTIME_DIR}`);

  console.log("\nBuilding bridge (cargo build -p conduit) ...");
  if ((await run(["cargo", "build", "-p", "conduit"], repoRoot)) !== 0) {
    throw new Error("bridge build failed");
  }

  rmSync(RUNTIME_DIR, { recursive: true, force: true });
  mkdirSync(RUNTIME_DIR, { recursive: true });

  console.log("\nLaunching headless editor ...");
  const editor = Bun.spawn(godotCommand(godot, ["--headless", "--editor", "--path", "example-project"], false), {
    cwd: repoRoot,
    env: conduitEnv(RUNTIME_DIR),
    stdout: "ignore",
    stderr: "ignore",
  });

  let client: Client | null = null;
  try {
    const endpoint = await waitForEditor(RUNTIME_DIR, 60_000);
    record("editor_bound", true, `editor bridge bound at ${endpointKey(endpoint)}`);
    client = await connectBroker(RUNTIME_DIR);
    await assertEvalIsGone(client);
    await namedGapChecks(client);
    await controlChecks(client);
    await otherMemberKindChecks(client);
    await sweepChecks(client);
    await docsCrossCheck(client);
  } finally {
    await client?.close().catch(() => {});
    killTree(editor);
    await editor.exited.catch(() => {});
    rmSync(RUNTIME_DIR, { recursive: true, force: true });
  }

  console.log("\n=== Phase 22 acceptance summary ===");
  for (const c of checks) {
    console.log(`  ${c.pass ? "PASS" : "FAIL"}  ${c.name}`);
  }
  const failed = checks.filter((c) => !c.pass);
  if (failed.length > 0) {
    console.log(`\n${failed.length} check(s) failed.`);
    process.exit(1);
  }
  console.log("\nAll phase 22 checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
