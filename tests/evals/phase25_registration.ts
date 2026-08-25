#!/usr/bin/env bun
// Live acceptance for phase 25, the regrade of the last two T2 tutorial
// clusters. This runner exists because a regrade can ship without any check at
// all, which would make the phase's criterion "the numbers moved".
//
// Two claims in scripts/coverage/section-rules.ts carry most of the 61 headings
// that left T2, and both are mechanism claims rather than judgment calls, so
// both are driven here rather than argued:
//
//   t1:plugin_authoring -- authoring an editor plugin is gd_asset_add for
//   plugin.cfg plus gd_script_create for the scripts, and gd_editor_plugin
//   enable makes the engine run the plugin's _enter_tree, which is where the
//   docs put add_import_plugin and add_autoload_singleton. Phase 15 already
//   showed _enter_tree runs; what was never shown is that what it registers
//   there is real. So this runner walks tutorials/plugins/editor/import_plugins
//   end to end: write the plugin with the tools, enable it, add a file with the
//   extension only that plugin recognises, reimport, and read the sidecar back.
//   An implementation where enabling only wrote editor_plugins/enabled would
//   leave the file unclaimed and fail.
//
//   t0:po_registration -- "Loading a messages file in Godot" is
//   gd_translations op add, the same action t0:translation_registration already
//   grades T0 one page over. The old rule called it eval-only because the
//   needle "messages file" reached it first.
//
// The third check is the honest half. Four headings stayed T2 because
// gd_import_settings writes the sidecar's [params] and nothing else, so the
// rows that did not move are pinned from outside too: a key the sidecar does
// not carry is refused, which is exactly what `_subresources` and the [remap]
// importer key run into. Phase 24 set that precedent by driving the mechanism
// it had rejected rather than asserting the rejection once.
//
// As in every runner since phase 10, the broker runs with --disable-eval. All
// of this is reachable from GDScript, so a runner with gd_editor_eval
// registered would pass whether or not the tools it names existed.
//
// Headless editor only: plugins, autoloads, translations and import settings
// all write project state through the editor's own interfaces.
//
// Run with `bun tests/evals/phase25_registration.ts` (needs GODOT_BIN).

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import {
  conduitEnv,
  endpointKey,
  exampleProject,
  godotCommand,
  killTree,
  repoRoot,
  resolveGodot,
  runtimeDir,
  waitForEditor,
} from "./harness.ts";

const RUNTIME_DIR = runtimeDir("p25");
const EDITOR_LOG = join(RUNTIME_DIR, "editor.log");
const PROJECT_GODOT = join(exampleProject, "project.godot");

const PLUGIN = "phase25_import";
const PLUGIN_DIR_RES = `res://addons/${PLUGIN}`;
const PLUGIN_DIR = join(exampleProject, "addons", PLUGIN);
const AUTOLOAD_NAME = "ConduitPhase25Auto";
const IMPORTER_NAME = "conduit.phase25";
const PLUGIN_OPTION = "conduit_marker";

const SOURCE_RES = "res://conduit_phase25_source.p25";
const PO_RES = "res://conduit_phase25.po";
const PO_KEY = "CONDUIT_PHASE25_KEY";
const PO_VALUE = "Bonjour";

// Written through gd_asset_add rather than checked in, because "the agent can
// write this" is half of what the rule claims.
const PLUGIN_CFG = `[plugin]

name="Conduit Phase 25 Import"
description="Acceptance fixture: registers an import plugin and an autoload from _enter_tree."
author="Conduit"
version="1.0"
script="phase25_plugin.gd"
`;

// load() rather than preload(): preload resolves when the plugin script is
// parsed, and these files were written moments ago in the same session, so
// deferring to enable time takes the editor's script cache out of the picture.
const PLUGIN_SCRIPT = `@tool
extends EditorPlugin

const AUTOLOAD_NAME := "${AUTOLOAD_NAME}"
const AUTOLOAD_PATH := "${PLUGIN_DIR_RES}/phase25_auto.gd"
const IMPORTER_PATH := "${PLUGIN_DIR_RES}/phase25_importer.gd"

var _importer: EditorImportPlugin

func _enter_tree() -> void:
	var script := load(IMPORTER_PATH)
	_importer = script.new()
	add_import_plugin(_importer)
	add_autoload_singleton(AUTOLOAD_NAME, AUTOLOAD_PATH)

func _exit_tree() -> void:
	remove_autoload_singleton(AUTOLOAD_NAME)
	if _importer != null:
		remove_import_plugin(_importer)
		_importer = null
`;

// The importer from the docs' own tutorial, cut to what the checks read back:
// an extension nothing else claims, one import option, and an artifact.
const IMPORTER_SCRIPT = `@tool
extends EditorImportPlugin

func _get_importer_name() -> String:
	return "${IMPORTER_NAME}"

func _get_visible_name() -> String:
	return "Conduit Phase 25 Text"

func _get_recognized_extensions() -> PackedStringArray:
	return PackedStringArray(["p25"])

func _get_save_extension() -> String:
	return "res"

func _get_resource_type() -> String:
	return "Resource"

func _get_preset_count() -> int:
	return 1

func _get_preset_name(preset_index: int) -> String:
	return "Default"

func _get_import_options(path: String, preset_index: int) -> Array[Dictionary]:
	return [{ "name": "${PLUGIN_OPTION}", "default_value": "unset" }]

func _get_option_visibility(path: String, option_name: StringName, options: Dictionary) -> bool:
	return true

func _get_import_order() -> int:
	return 0

func _get_priority() -> float:
	return 1.0

func _import(source_file: String, save_path: String, options: Dictionary, platform_variants: Array[String], gen_files: Array[String]) -> Error:
	var resource := Resource.new()
	resource.resource_name = FileAccess.get_file_as_string(source_file).strip_edges()
	return ResourceSaver.save(resource, "%s.%s" % [save_path, _get_save_extension()])
`;

const AUTOLOAD_SCRIPT = `extends Node
`;

const PO_SOURCE = `msgid ""
msgstr ""
"Language: fr\\n"
"Content-Type: text/plain; charset=UTF-8\\n"

msgid "${PO_KEY}"
msgstr "${PO_VALUE}"
`;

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

interface ToolContent {
  type: string;
  text?: string;
}
interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

async function callJson(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = (await client.callTool({ name, arguments: args })) as ToolResult;
  const text = result.content.find((c) => c.type === "text")?.text ?? "{}";
  if (result.isError) {
    throw new Error(`${name} failed: ${text}`);
  }
  return JSON.parse(text);
}

async function callExpectingError(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = (await client.callTool({ name, arguments: args })) as ToolResult;
  const text = result.content.find((c) => c.type === "text")?.text ?? "";
  if (!result.isError) {
    throw new Error(`${name} unexpectedly succeeded: ${text}`);
  }
  return text;
}

function base64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function projectGodot(): string {
  return readFileSync(PROJECT_GODOT, "utf8");
}

function cleanupFixtures(): void {
  rmSync(PLUGIN_DIR, { recursive: true, force: true });
  for (const entry of readdirSync(exampleProject)) {
    if (entry.startsWith("conduit_phase25")) {
      rmSync(join(exampleProject, entry), { force: true });
    }
  }
  const imported = join(exampleProject, ".godot", "imported");
  if (existsSync(imported)) {
    for (const entry of readdirSync(imported)) {
      if (entry.startsWith("conduit_phase25")) {
        rmSync(join(imported, entry), { force: true });
      }
    }
  }
}

/**
 * The premise of the whole runner, as in phase 15. With gd_editor_eval
 * registered, every check below could be passing for the wrong reason.
 */
async function assertEvalIsGone(client: Client): Promise<void> {
  const listed = await client.listTools();
  const names = listed.tools.map((tool) => tool.name);
  const present = ["gd_editor_eval", "gd_game_eval"].filter((n) => names.includes(n));
  record("eval_disabled", present.length === 0, present.length === 0 ? "neither eval tool is registered" : `still registered: ${present.join(", ")}`);
}

/**
 * The claim t1:plugin_authoring makes, in the order the tutorial makes it:
 * write the scripts, write plugin.cfg, enable, and let the engine register.
 */
async function authorAndEnablePlugin(client: Client): Promise<void> {
  // Neither gd_asset_add nor gd_script_create creates the directory it writes
  // into -- one is std::fs::write, the other ResourceSaver.save, and both fail
  // on a missing parent. The addons subdirectory a plugin needs therefore comes
  // from DirAccess.make_dir_recursive_absolute, static and so reachable through
  // the class: target grammar phase 19 added. Recorded in docs/api-gaps.md,
  // because it is a real seam and it is also part of what this rule claims: the
  // composition is three general verbs, and this is the fourth.
  const made = await callJson(client, "gd_scene_node_call", {
    target: "class:DirAccess",
    method: "make_dir_recursive_absolute",
    args: [PLUGIN_DIR_RES],
  });
  record(
    "addons_directory_created",
    (made.result ?? made.value) === 0,
    `DirAccess.make_dir_recursive_absolute("${PLUGIN_DIR_RES}") returned ${JSON.stringify(made.result ?? made.value)}`,
  );

  await callJson(client, "gd_script_create", { path: `${PLUGIN_DIR_RES}/phase25_importer.gd`, template_source: IMPORTER_SCRIPT });
  await callJson(client, "gd_script_create", { path: `${PLUGIN_DIR_RES}/phase25_auto.gd`, template_source: AUTOLOAD_SCRIPT });
  await callJson(client, "gd_script_create", { path: `${PLUGIN_DIR_RES}/phase25_plugin.gd`, template_source: PLUGIN_SCRIPT });
  await callJson(client, "gd_asset_add", { path: `${PLUGIN_DIR_RES}/plugin.cfg`, data_base64: base64(PLUGIN_CFG) });

  const listed = await callJson(client, "gd_editor_plugin", { op: "list" });
  const found = (listed.plugins ?? []).some((p: any) => p.plugin === PLUGIN || p.name === PLUGIN);
  record(
    "plugin_authored_with_tools",
    found,
    found ? `gd_script_create and gd_asset_add produced a plugin the editor lists as ${PLUGIN}` : `gd_editor_plugin list does not show ${PLUGIN}: ${JSON.stringify(listed.plugins)}`,
  );

  const enabled = await callJson(client, "gd_editor_plugin", { op: "enable", plugin: PLUGIN });
  record(
    "plugin_enabled",
    enabled.enabled === true,
    `enabled=${enabled.enabled} (was ${enabled.previous})`,
  );
}

/**
 * add_autoload_singleton runs inside _enter_tree, so a registration that never
 * happened shows up as an autoload the project does not have. This is the
 * cheap half of the mechanism claim; the import round trip below is the half
 * that survives a sceptic.
 */
async function autoloadRegistrationChecks(client: Client): Promise<void> {
  const listed = await callJson(client, "gd_autoload", { op: "list" });
  const names = (listed.autoloads ?? []).map((a: any) => a.name ?? a);
  const registered = names.includes(AUTOLOAD_NAME);
  record(
    "enter_tree_registered_autoload",
    registered && projectGodot().includes(AUTOLOAD_NAME),
    registered ? `gd_autoload list reports ${AUTOLOAD_NAME}, and project.godot holds it` : `autoloads are ${JSON.stringify(names)}`,
  );
}

/**
 * The tutorial the five import_plugins headings describe, end to end. The
 * sidecar answers three separate questions at once: which importer claimed the
 * file (so the plugin was registered), which options it has (so
 * _get_import_options ran), and what came out (so _import ran).
 */
async function importPluginChecks(client: Client): Promise<void> {
  await callJson(client, "gd_asset_add", { path: SOURCE_RES, data_base64: base64("conduit-phase25-payload") });
  await callJson(client, "gd_asset_reimport", { path: SOURCE_RES });

  const settings = await callJson(client, "gd_import_settings", { path: SOURCE_RES });
  const claimed = settings.importer === IMPORTER_NAME;
  const hasOption = Object.prototype.hasOwnProperty.call(settings.params ?? {}, PLUGIN_OPTION);
  const produced = Array.isArray(settings.imported_paths) && settings.imported_paths.length > 0;
  record(
    "registered_import_plugin_claimed_the_file",
    claimed && hasOption && produced,
    `importer=${settings.importer}, options=${JSON.stringify(Object.keys(settings.params ?? {}))}, artifacts=${JSON.stringify(settings.imported_paths)}`,
  );

  // The option exists only because the plugin declared it, so writing it is
  // also a check that gd_import_settings and a plugin-defined option meet.
  const written = await callJson(client, "gd_import_settings", {
    path: SOURCE_RES,
    op: "set",
    params: { [PLUGIN_OPTION]: "written-by-phase25" },
  });
  const readBack = await callJson(client, "gd_import_settings", { path: SOURCE_RES });
  record(
    "plugin_defined_option_round_trips",
    readBack.params?.[PLUGIN_OPTION] === "written-by-phase25",
    `set reported ${JSON.stringify(written.params)}, get now reports ${JSON.stringify(readBack.params?.[PLUGIN_OPTION])}`,
  );
}

/**
 * The inverse. _exit_tree removes both registrations, so disabling has to take
 * the autoload with it; an "enabled" flag that was only ever a settings key
 * would leave it behind.
 */
async function disableChecks(client: Client): Promise<void> {
  const disabled = await callJson(client, "gd_editor_plugin", { op: "disable", plugin: PLUGIN });
  const listed = await callJson(client, "gd_autoload", { op: "list" });
  const names = (listed.autoloads ?? []).map((a: any) => a.name ?? a);
  record(
    "disable_ran_exit_tree",
    disabled.enabled === false && !names.includes(AUTOLOAD_NAME),
    `enabled=${disabled.enabled}, autoloads now ${JSON.stringify(names)}`,
  );
}

/**
 * t0:po_registration. Two halves, because either alone would be weak: the .po
 * goes into internationalization/locale/translations like any other
 * translation, and it is a Translation the engine can actually load, so the
 * registration names something real rather than a string in a list.
 */
async function poRegistrationChecks(client: Client): Promise<void> {
  await callJson(client, "gd_asset_add", { path: PO_RES, data_base64: base64(PO_SOURCE) });

  const added = await callJson(client, "gd_translations", { op: "add", path: PO_RES });
  const listed = await callJson(client, "gd_translations", { op: "list" });
  const stored = projectGodot();
  record(
    "po_registers_as_a_translation",
    (added.translations ?? []).includes(PO_RES) && (listed.translations ?? []).includes(PO_RES) && stored.includes("conduit_phase25.po"),
    `list reports ${JSON.stringify(listed.translations)}; project.godot holds the entry`,
  );

  const loaded = await callJson(client, "gd_scene_node_call", {
    target: "singleton:ResourceLoader",
    method: "load",
    args: [PO_RES],
    capture: true,
  });
  const handle = loaded.handle ?? loaded.result?.handle;
  if (typeof handle !== "string") {
    record("po_loads_as_a_translation", false, `ResourceLoader.load returned no handle: ${JSON.stringify(loaded)}`);
    return;
  }
  const message = await callJson(client, "gd_scene_node_call", {
    target: handle,
    method: "get_message",
    args: [PO_KEY],
  });
  const value = message.result ?? message.value;
  record(
    "po_loads_as_a_translation",
    value === PO_VALUE,
    `${handle}.get_message("${PO_KEY}") = ${JSON.stringify(value)}`,
  );
}

/**
 * The rows that did not move, pinned from outside. gd_import_settings writes
 * the sidecar's [params] and refuses a key that is not already there, which is
 * the wall in front of both `_subresources` (present in the 4.7 reference but
 * never measured in a sidecar) and the [remap] importer key that "Using
 * animation libraries" changes. A silent insert here would have made those
 * four headings look reachable.
 */
async function importSettingsBoundaryChecks(client: Client): Promise<void> {
  const unknown = await callExpectingError(client, "gd_import_settings", {
    path: SOURCE_RES,
    op: "set",
    params: { "nodes/root_type": "Node3D" },
  });
  const remap = await callExpectingError(client, "gd_import_settings", {
    path: SOURCE_RES,
    op: "set",
    params: { importer: "scene" },
  });
  record(
    "import_settings_writes_params_only",
    unknown.includes("no import option") && remap.includes("no import option"),
    "an option the sidecar does not carry is refused, for a [params] key and for the [remap] importer key alike",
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
  cleanupFixtures();

  // Same reasoning as phase 15: project.godot is tracked, and an enabled
  // plugin, a registered autoload and a registered translation are not inert
  // residue. Restoring the exact bytes survives a mid-run crash.
  const projectSnapshot = readFileSync(PROJECT_GODOT);

  console.log("\nLaunching headless editor ...");
  const editor = Bun.spawn(
    godotCommand(godot, ["--headless", "--editor", "--path", "example-project", "--log-file", EDITOR_LOG], false),
    { cwd: repoRoot, env: conduitEnv(RUNTIME_DIR), stdout: "ignore", stderr: "ignore" },
  );

  let client: Client | null = null;
  try {
    const endpoint = await waitForEditor(RUNTIME_DIR, 60_000);
    record("editor_bound", true, `editor bridge bound at ${endpointKey(endpoint)}`);

    client = await connectBroker(["--disable-eval"]);
    await assertEvalIsGone(client);
    await authorAndEnablePlugin(client);
    await autoloadRegistrationChecks(client);
    await importPluginChecks(client);
    await importSettingsBoundaryChecks(client);
    await disableChecks(client);
    await poRegistrationChecks(client);
  } finally {
    await client?.close().catch(() => {});
    killTree(editor);
    await editor.exited.catch(() => {});
    writeFileSync(PROJECT_GODOT, projectSnapshot);
    cleanupFixtures();
    rmSync(RUNTIME_DIR, { recursive: true, force: true });
  }

  console.log("\n=== Phase 25 acceptance summary ===");
  for (const c of checks) {
    console.log(`  ${c.pass ? "PASS" : "FAIL"}  ${c.name}`);
  }
  const failed = checks.filter((c) => !c.pass);
  if (failed.length > 0) {
    console.log(`\n${failed.length} check(s) failed.`);
    process.exit(1);
  }
  console.log("\nAll phase 25 checks passed.");
}

async function connectBroker(extraArgs: string[]): Promise<Client> {
  const transport = new StdioClientTransport({
    command: "bun",
    args: [join(repoRoot, "broker", "src", "index.ts"), ...extraArgs],
    env: conduitEnv(RUNTIME_DIR),
  });
  const client = new Client({ name: "phase25-acceptance", version: "0.7.3" });
  await client.connect(transport);
  return client;
}

main().catch((error) => {
  console.error(`\nRunner failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
