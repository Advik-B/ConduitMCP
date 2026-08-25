#!/usr/bin/env bun
// Phase 23 live acceptance runner: painting a tilemap in one call, at edit time.
//
// `gd_tilemap` could only ever write one cell per call, which is why
// `t2:tilemap_editor_page` graded the TileMap editor's paint tools "eval only":
// Line, Rectangle and Bucket Fill are not engine calls, so an agent had to
// reimplement the geometry and spend a round trip per cell. The paint ops close
// that, and `gd_scene_tilemap` puts them on the editor bridge, because the
// broker routes one tool name to one bridge and the tutorial being graded is an
// edit-time workflow: tiles you paint are tiles you want saved in a scene.
//
// The load-bearing check here is the undo one, and it is deliberately
// adversarial. `set_pattern` would have been the obvious way to build an undo
// half, and it pastes rather than replaces, so it cannot restore a cell that
// was empty before the paint. So the paint spans a mix of occupied and empty
// cells and both kinds must come back -- a check that only asserted the
// occupied half would pass against exactly the implementation this design
// rejects. The terrain check is adversarial for a different reason: autotiling
// that quietly did nothing would pass any "the cells I named are painted"
// assertion, so it asserts that cells nobody named changed too.
//
// Headless throughout, and with --disable-eval, so nothing here is eval in
// disguise. Run with `bun tests/evals/phase23_tilemap_paint.ts` (needs GODOT_BIN).

import { mkdirSync, readFileSync, rmSync } from "node:fs";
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

const RUNTIME_DIR = runtimeDir("p23");
const SCENE = "res://phase23.tscn";
const TILESET = "res://phase23_tileset.tres";
const LAYER = "Tiles";
const SCRATCH = "Scratch";

// The fixture's atlas is 4x4 and tile index i carries exactly the side peering
// bits of i (1 right, 2 bottom, 4 left, 8 top), so autotiling has a distinct
// tile for every neighbourhood and a terrain paint produces visibly different
// atlas coordinates per cell. A fixture whose tiles were interchangeable would
// let a broken terrain call look identical to a working one.
const ATLAS_OF = (index: number) => ({ x: index % 4, y: Math.floor(index / 4) });
// A tile that is never what autotiling picks for a connected cell, so a
// pre-painted cell is distinguishable from a re-tiled one.
const PLAIN = ATLAS_OF(0);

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

function textOf(result: ToolResult): string {
  return result.content.find((c) => c.type === "text")?.text ?? "";
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

async function callJson(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await call(client, name, args);
  const text = textOf(result);
  if (result.isError) {
    throw new Error(`${name} failed: ${text}`);
  }
  return JSON.parse(text);
}

/** The error text of a call that is expected to fail; throws if it succeeded. */
async function callError(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await call(client, name, args);
  if (!result.isError) {
    throw new Error(`${name} was expected to fail but returned ${textOf(result)}`);
  }
  return textOf(result);
}

const vec2i = (x: number, y: number) => ({ __type: "Vector2i", x, y });

async function connectBroker(rtDir: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: "bun",
    args: [join(repoRoot, "broker", "src", "index.ts"), "--disable-eval"],
    env: conduitEnv(rtDir),
  });
  const client = new Client({ name: "phase23-acceptance", version: "0.7.3" });
  await client.connect(transport);
  return client;
}

function spawnEditor(godot: string, rtDir: string): ReturnType<typeof Bun.spawn> {
  return Bun.spawn(godotCommand(godot, ["--headless", "--editor", "--path", "example-project"], false), {
    cwd: repoRoot,
    env: conduitEnv(rtDir),
    stdout: "ignore",
    stderr: "ignore",
  });
}

// The geometry the tool claims to implement, computed independently here so the
// assertions grade the bridge against Bresenham rather than against itself.
function bresenham(from: [number, number], to: [number, number]): string[] {
  let [x, y] = from;
  const [x1, y1] = to;
  const dx = Math.abs(x1 - x);
  const dy = -Math.abs(y1 - y);
  const sx = x < x1 ? 1 : -1;
  const sy = y < y1 ? 1 : -1;
  let error = dx + dy;
  const cells: string[] = [];
  for (;;) {
    cells.push(`${x},${y}`);
    if (x === x1 && y === y1) return cells;
    const doubled = error * 2;
    if (doubled >= dy) {
      error += dy;
      x += sx;
    }
    if (doubled <= dx) {
      error += dx;
      y += sy;
    }
  }
}

const key = (cell: { coords: { x: number; y: number } }) => `${cell.coords.x},${cell.coords.y}`;

/**
 * Every occupied cell of a layer, as "x,y" -> "atlasX,atlasY".
 *
 * Paged to exhaustion rather than read once. used_cells caps a page at 1024, so
 * a single call over a 70x70 layer returns a fifth of it and every "the layer
 * holds N cells" assertion below would silently be about the first page.
 */
async function occupied(client: Client, node: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  let offset = 0;
  for (;;) {
    const page = await callJson(client, "gd_scene_tilemap", {
      op: "used_cells",
      node_path: node,
      limit: 1024,
      offset,
    });
    for (const cell of page.items ?? []) {
      map.set(key(cell), `${cell.atlas_coords.x},${cell.atlas_coords.y}`);
    }
    if (typeof page.next_offset !== "number" || (page.items ?? []).length === 0) return map;
    offset = page.next_offset;
  }
}

async function clearLayer(client: Client, node: string): Promise<void> {
  await callJson(client, "gd_scene_tilemap", { op: "clear", node_path: node });
}

/**
 * The premise. With gd_editor_eval registered an agent could paint by
 * evaluating GDScript and every check below would prove nothing about the tool.
 */
async function assertEvalIsGone(client: Client): Promise<void> {
  const names = (await client.listTools()).tools.map((t) => t.name);
  const evals = names.filter((n) => n === "gd_game_eval" || n === "gd_editor_eval");
  record("eval_disabled", evals.length === 0, `--disable-eval left no eval tools registered (${names.length} tools)`);
  record(
    "the_editor_twin_is_registered",
    names.includes("gd_scene_tilemap") && names.includes("gd_tilemap"),
    "gd_scene_tilemap and gd_tilemap are both on the surface; the broker routes each to its own bridge",
  );
}

/**
 * Open the edited scene and do not return until the editor has actually built
 * it, re-opening until it has.
 *
 * `phase23.tscn` references its TileSet as an `ext_resource` by `uid://`, and
 * both TileMapLayer nodes carry `tile_set = ExtResource("1")`. On a cold
 * project the UID cache does not exist yet, so until the editor's first
 * filesystem scan has registered the `.tres`, opening the scene yields a root
 * with those two nodes missing -- `GridMap`, which references nothing,
 * survives, which is why the failure reads as "No node at path 'Tiles' ...
 * Nearest existing ancestor: '.'" rather than as a failure to open.
 *
 * `is_scanning()` is polled first because it is the same signal the bridge's
 * own `RescanPending` waits on, but it is not trusted on its own: immediately
 * after the listener binds the scan may not have started, so a poll can settle
 * early. The loop below is the part that actually holds, because it tests the
 * postcondition the rest of the runner needs rather than a proxy for it.
 */
async function openSceneWhenReady(client: Client, path: string, requiredNode: string, timeoutMs = 90_000): Promise<void> {
  const fs = await callJson(client, "gd_scene_node_call", {
    target: "singleton:EditorInterface",
    method: "get_resource_filesystem",
    capture: true,
  });
  const fsHandle = fs.handle as string;
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const scanning = (await callJson(client, "gd_scene_node_call", { target: fsHandle, method: "is_scanning" })).result;
      if (scanning === true) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      await callJson(client, "gd_scene_open", { path });
      const found = await callJson(client, "gd_scene_find_nodes", { name_pattern: requiredNode });
      if ((found.items ?? []).length > 0) {
        return;
      }
      // The scene opened without the nodes that depend on the unresolved UID.
      // Re-opening after the scan registers it is what fixes it; nothing
      // repairs an already-open scene in place.
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  } finally {
    await client.callTool({ name: "gd_scene_object", arguments: { op: "release", handle: fsHandle } }).catch(() => {});
  }
  throw new Error(`${path} did not open with a '${requiredNode}' node before the deadline`);
}

/**
 * Fixture validity, first and loudly.
 *
 * `set_cells_terrain_connect` against a TileSet with no terrain set does
 * nothing at all and returns nothing, so every terrain assertion below would
 * pass on an empty fixture. This is phase 21's silent-wrong-file failure and
 * phase 22's decorate-everything failure in a new costume, so the fixture is
 * graded before anything is graded against it.
 */
async function fixtureChecks(client: Client): Promise<void> {
  const query = async (method: string, args: unknown[] = []) =>
    (await callJson(client, "gd_resource_call", { path: TILESET, method, args, save: false })).result;

  const sets = await query("get_terrain_sets_count");
  const terrains = await query("get_terrains_count", [0]);
  const name = await query("get_terrain_name", [0, 0]);
  const mode = await query("get_terrain_set_mode", [0]);
  record(
    "the_fixture_has_a_terrain_set",
    sets === 1 && terrains === 1 && name === "ground" && mode === 2,
    `terrain sets=${sets}, terrains=${terrains}, name=${JSON.stringify(name)}, mode=${mode} (2 is MATCH_SIDES)`,
  );

  const source = await callJson(client, "gd_resource_call", {
    path: TILESET,
    method: "get_source",
    args: [0],
    save: false,
    capture: true,
  });
  const handle = source.handle as string;
  const tiles = (
    await callJson(client, "gd_scene_node_call", { target: handle, method: "get_tiles_count" })
  ).result;

  // Tile index i must carry exactly the side bits of i. Read every one of the
  // sixteen rather than a sample: a fixture where the tiles are interchangeable
  // is precisely the one that makes a broken terrain call look like a working
  // one, and a sample of a few would not notice.
  const RIGHT = 0;
  const BOTTOM = 4;
  const LEFT = 8;
  const TOP = 12;
  const bits = [
    [RIGHT, 1],
    [BOTTOM, 2],
    [LEFT, 4],
    [TOP, 8],
  ] as const;
  let masksMatch = true;
  const observed: number[] = [];
  for (let i = 0; i < 16; i += 1) {
    const data = await callJson(client, "gd_scene_node_call", {
      target: handle,
      method: "get_tile_data",
      args: [vec2i(ATLAS_OF(i).x, ATLAS_OF(i).y), 0],
      capture: true,
    });
    let mask = 0;
    for (const [neighbour, value] of bits) {
      const bit = (
        await callJson(client, "gd_scene_node_call", {
          target: data.handle,
          method: "get_terrain_peering_bit",
          args: [neighbour],
        })
      ).result;
      if (bit === 0) mask |= value;
    }
    observed.push(mask);
    if (mask !== i) masksMatch = false;
    await call(client, "gd_scene_object", { op: "release", handle: data.handle });
  }
  await call(client, "gd_scene_object", { op: "release", handle });
  record(
    "the_fixture_tiles_carry_distinct_peering_bits",
    tiles === 16 && masksMatch,
    `${tiles} tiles; atlas index -> side mask ${observed.join(",")} (must be 0..15 in order)`,
  );
}

async function geometryChecks(client: Client): Promise<void> {
  await clearLayer(client, LAYER);

  console.log("\nLine ...");
  const line = await callJson(client, "gd_scene_tilemap", {
    op: "line",
    node_path: LAYER,
    from: [0, 0],
    to: [5, 3],
    source_id: 0,
    atlas_coords: [PLAIN.x, PLAIN.y],
  });
  const expected = bresenham([0, 0], [5, 3]);
  const painted = [...(await occupied(client, LAYER)).keys()].sort();
  record(
    "a_line_paints_exactly_the_bresenham_cells",
    JSON.stringify(painted) === JSON.stringify([...expected].sort()) &&
      line.changed_count === expected.length,
    `expected ${expected.length} cells (${expected.join(" ")}), layer holds ${painted.length} (${painted.join(" ")})`,
  );
  record(
    "an_edit_time_paint_is_undoable",
    line.undoable === true && typeof line.action_name === "string",
    `action_name=${JSON.stringify(line.action_name)}, undoable=${line.undoable}`,
  );

  console.log("\nRectangle, hollow and solid ...");
  await clearLayer(client, LAYER);
  const hollow = await callJson(client, "gd_scene_tilemap", {
    op: "rect",
    node_path: LAYER,
    region: { x: 0, y: 0, w: 5, h: 5 },
    filled: false,
    atlas_coords: [PLAIN.x, PLAIN.y],
  });
  const ring = await occupied(client, LAYER);
  record(
    "a_hollow_rect_is_the_border_only",
    hollow.changed_count === 16 && ring.size === 16 && !ring.has("2,2") && ring.has("0,0") && ring.has("4,4"),
    `${hollow.changed_count} cells painted, centre (2,2) ${ring.has("2,2") ? "painted" : "empty"}`,
  );

  console.log("\nBucket fill inside the ring ...");
  // The ring above is the boundary; the fill must stop at it and must not
  // escape into the unbounded empty plane outside.
  const fill = await callJson(client, "gd_scene_tilemap", {
    op: "bucket_fill",
    node_path: LAYER,
    coords: [2, 2],
    atlas_coords: [ATLAS_OF(15).x, ATLAS_OF(15).y],
  });
  const afterFill = await occupied(client, LAYER);
  const interior = ["1,1", "1,2", "1,3", "2,1", "2,2", "2,3", "3,1", "3,2", "3,3"];
  const filledInterior = interior.every((c) => afterFill.get(c) === `${ATLAS_OF(15).x},${ATLAS_OF(15).y}`);
  const borderIntact = [...ring.keys()].every((c) => afterFill.get(c) === `${PLAIN.x},${PLAIN.y}`);
  record(
    "a_bucket_fill_stops_at_the_boundary",
    fill.changed_count === 9 && filledInterior && borderIntact && afterFill.size === 25,
    `filled ${fill.changed_count} interior cells, border unchanged=${borderIntact}, layer holds ${afterFill.size}`,
  );

  console.log("\nBucket fill bounds ...");
  const outside = await callError(client, "gd_scene_tilemap", {
    op: "bucket_fill",
    node_path: LAYER,
    coords: [500, 500],
    region: { x: 0, y: 0, w: 5, h: 5 },
  });
  record(
    "a_fill_outside_its_bounds_is_refused_by_name",
    outside.includes("invalid_args") && outside.includes("region"),
    `refused with: ${outside.slice(0, 110)}`,
  );

  console.log("\nDerived state is not stale ...");
  // The class reference says set_cell defers the layer's internal update to the
  // end of the frame. If used_rect were part of that deferral, a fill whose
  // bounds come from cells written moments earlier would compute against a map
  // that predates them -- succeeds, returns something, wrong.
  await clearLayer(client, LAYER);
  await callJson(client, "gd_scene_tilemap", {
    op: "rect",
    node_path: LAYER,
    region: { x: 10, y: 10, w: 5, h: 5 },
    filled: false,
    atlas_coords: [PLAIN.x, PLAIN.y],
  });
  const fresh = await callJson(client, "gd_scene_tilemap", {
    op: "bucket_fill",
    node_path: LAYER,
    coords: [12, 12],
    atlas_coords: [ATLAS_OF(15).x, ATLAS_OF(15).y],
  });
  record(
    "a_fill_sees_cells_written_by_the_previous_call",
    fresh.changed_count === 9,
    `filled ${fresh.changed_count} cells inside a ring drawn one call earlier (9 expected)`,
  );

  console.log("\nScatter ...");
  await clearLayer(client, LAYER);
  const scatterArgs = {
    op: "scatter",
    node_path: LAYER,
    region: { x: 0, y: 0, w: 20, h: 20 },
    probability: 0.5,
    seed: 99,
    atlas_coords: [PLAIN.x, PLAIN.y],
  };
  const first = await callJson(client, "gd_scene_tilemap", scatterArgs);
  const firstCells = [...(await occupied(client, LAYER)).keys()].sort().join(" ");
  await clearLayer(client, LAYER);
  const again = await callJson(client, "gd_scene_tilemap", scatterArgs);
  const againCells = [...(await occupied(client, LAYER)).keys()].sort().join(" ");
  await clearLayer(client, LAYER);
  await callJson(client, "gd_scene_tilemap", { ...scatterArgs, seed: 100 });
  const otherCells = [...(await occupied(client, LAYER)).keys()].sort().join(" ");
  record(
    "a_seeded_scatter_reproduces_and_a_different_seed_does_not",
    firstCells === againCells && firstCells !== otherCells && first.changed_count === again.changed_count,
    `seed 99 painted ${first.changed_count} of 400 twice identically; seed 100 painted a different set`,
  );

  console.log("\nCell cap ...");
  const over = await callError(client, "gd_scene_tilemap", {
    op: "rect",
    node_path: LAYER,
    region: { x: 0, y: 0, w: 100, h: 100 },
  });
  record(
    "an_oversized_paint_is_refused_with_the_count_and_the_cap",
    over.includes("invalid_args") && over.includes("10000") && over.includes("4096"),
    `refused with: ${over.slice(0, 110)}`,
  );
}

/**
 * The check this phase exists for.
 *
 * Paint over a deliberate mix of occupied and empty cells, undo, and require
 * both kinds back. A `set_pattern`-based undo would restore the occupied cells
 * and leave the previously-empty ones painted, and would pass a check that only
 * looked at the first half.
 */
async function undoChecks(client: Client): Promise<void> {
  console.log("\nUndo restores empty cells as empty ...");
  await clearLayer(client, LAYER);
  // Three occupied cells with a known tile; (1,0) and (3,0) stay empty.
  await callJson(client, "gd_scene_tilemap", {
    op: "paint",
    node_path: LAYER,
    cells: [[0, 0], [2, 0], [4, 0]],
    atlas_coords: [PLAIN.x, PLAIN.y],
  });
  const before = await occupied(client, LAYER);

  const paint = await callJson(client, "gd_scene_tilemap", {
    op: "line",
    node_path: LAYER,
    from: [0, 0],
    to: [4, 0],
    atlas_coords: [ATLAS_OF(15).x, ATLAS_OF(15).y],
  });
  const during = await occupied(client, LAYER);
  record(
    "the_paint_covered_both_occupied_and_empty_cells",
    during.size === 5 && paint.changed_count === 5 && before.size === 3,
    `3 cells were occupied and 2 empty; the line wrote ${paint.changed_count} and the layer now holds ${during.size}`,
  );

  const undone = await callJson(client, "gd_undo", {});
  const after = await occupied(client, LAYER);
  const occupiedRestored = ["0,0", "2,0", "4,0"].every((c) => after.get(c) === `${PLAIN.x},${PLAIN.y}`);
  const emptyRestored = !after.has("1,0") && !after.has("3,0");
  record(
    "undo_restores_the_cells_that_were_occupied",
    occupiedRestored,
    `(0,0) (2,0) (4,0) are back to atlas ${PLAIN.x},${PLAIN.y}; undo reported ${JSON.stringify(undone.action_name)}`,
  );
  record(
    "undo_restores_the_cells_that_were_empty",
    emptyRestored && after.size === 3,
    emptyRestored
      ? "(1,0) and (3,0) are empty again, which a set_pattern-based undo could not do"
      : `(1,0)/(3,0) are still painted: layer holds ${after.size} cells (${[...after.keys()].join(" ")})`,
  );

  const redone = await callJson(client, "gd_redo", {});
  const afterRedo = await occupied(client, LAYER);
  record(
    "redo_puts_the_paint_back",
    afterRedo.size === 5 && redone.performed === true,
    `redo of ${JSON.stringify(redone.action_name)} left ${afterRedo.size} cells`,
  );
  await callJson(client, "gd_undo", {});
}

async function patternChecks(client: Client): Promise<void> {
  console.log("\nPatterns ...");
  await clearLayer(client, LAYER);
  await clearLayer(client, SCRATCH);
  // An L, so a wrong rotation or offset on paste is visible.
  await callJson(client, "gd_scene_tilemap", {
    op: "paint",
    node_path: LAYER,
    cells: [[0, 0], [0, 1], [0, 2], [1, 2]],
    atlas_coords: [ATLAS_OF(9).x, ATLAS_OF(9).y],
  });
  const pattern = await callJson(client, "gd_scene_tilemap", {
    op: "pattern_get",
    node_path: LAYER,
    cells: [[0, 0], [0, 1], [0, 2], [1, 2]],
  });
  record(
    "pattern_get_mints_a_handle_on_the_selection",
    pattern.handle_class === "TileMapPattern" && pattern.cell_count === 4,
    `handle ${pattern.handle} holds a ${pattern.handle_class} of ${pattern.cell_count} cells, size ${pattern.size.x}x${pattern.size.y}`,
  );

  const pasted = await callJson(client, "gd_scene_tilemap", {
    op: "pattern_set",
    node_path: SCRATCH,
    coords: [10, 7],
    pattern: pattern.handle,
  });
  const scratch = await occupied(client, SCRATCH);
  const wanted = ["10,7", "10,8", "10,9", "11,9"];
  record(
    "pattern_set_pastes_the_same_shape_elsewhere",
    scratch.size === 4 &&
      wanted.every((c) => scratch.get(c) === `${ATLAS_OF(9).x},${ATLAS_OF(9).y}`) &&
      pasted.changed_count === 4,
    `pasted ${pasted.changed_count} cells at (10,7): ${[...scratch.keys()].sort().join(" ")}`,
  );

  // A pattern paste is a write like any other, so it is on the history too.
  await callJson(client, "gd_undo", {});
  record(
    "a_pattern_paste_is_undoable",
    (await occupied(client, SCRATCH)).size === 0,
    "undo emptied the scratch layer the pattern was pasted into",
  );

  const released = await callJson(client, "gd_scene_object", { op: "release", handle: pattern.handle });
  record(
    "the_pattern_handle_releases",
    released.released === pattern.handle && released.class === "TileMapPattern",
    `released ${released.released} (a ${released.class}); ${released.held} handles still held`,
  );

  const gone = await callError(client, "gd_scene_tilemap", {
    op: "pattern_set",
    node_path: SCRATCH,
    coords: [0, 0],
    pattern: pattern.handle,
  });
  record(
    "a_released_pattern_handle_is_refused",
    gone.includes("object_not_found") || gone.includes("invalid_args"),
    `refused with: ${gone.slice(0, 90)}`,
  );
}

async function terrainChecks(client: Client): Promise<void> {
  console.log("\nTerrains ...");
  await clearLayer(client, LAYER);
  const block: number[][] = [];
  for (let y = 0; y < 3; y += 1) {
    for (let x = 0; x < 3; x += 1) {
      block.push([x, y]);
    }
  }
  await callJson(client, "gd_scene_tilemap", {
    op: "terrain_connect",
    node_path: LAYER,
    cells: block,
    terrain_set: 0,
    terrain: 0,
  });
  const tiled = await occupied(client, LAYER);
  // The interior cell has neighbours on all four sides, the corners on two.
  // If the call had degenerated into a plain set_cell every atlas coord would
  // be identical, which is the failure this distinguishes.
  const distinct = new Set(tiled.values());
  record(
    "terrain_connect_autotiles_rather_than_stamping_one_tile",
    tiled.size === 9 && distinct.size > 1 && tiled.get("1,1") === `${ATLAS_OF(15).x},${ATLAS_OF(15).y}`,
    `9 cells took ${distinct.size} distinct tiles; the interior (1,1) is the all-sides tile ${tiled.get("1,1")}`,
  );

  console.log("\nTerrain edits reach cells nobody named ...");
  const before = new Map(tiled);
  const cleared = await callJson(client, "gd_scene_tilemap", {
    op: "terrain_connect",
    node_path: LAYER,
    cells: [[1, 1]],
    terrain_set: 0,
    terrain: -1,
  });
  const after = await occupied(client, LAYER);
  const unnamedChanged = [...before.keys()].filter(
    (c) => c !== "1,1" && before.get(c) !== after.get(c),
  );
  record(
    "an_autotile_edit_changes_neighbours_the_call_did_not_name",
    unnamedChanged.length > 0 && cleared.changed_count > 1,
    `clearing (1,1) re-tiled ${unnamedChanged.length} unnamed cells (${unnamedChanged.join(" ")}); the response reported ${cleared.changed_count} changes`,
  );

  // And the undo half has to cover them, which is the whole reason `affected`
  // asks the engine for surrounding cells instead of trusting the request.
  await callJson(client, "gd_undo", {});
  const restored = await occupied(client, LAYER);
  const identical =
    restored.size === before.size && [...before.keys()].every((c) => restored.get(c) === before.get(c));
  record(
    "undo_restores_the_neighbours_autotiling_touched",
    identical,
    identical
      ? "every one of the 9 cells is back to the tile it held before the terrain edit"
      : `layer differs: ${[...before.keys()].filter((c) => restored.get(c) !== before.get(c)).join(" ")}`,
  );

  console.log("\nTerrain path ...");
  await clearLayer(client, LAYER);
  const path = await callJson(client, "gd_scene_tilemap", {
    op: "terrain_path",
    node_path: LAYER,
    cells: [[0, 0], [1, 0], [2, 0], [3, 0]],
    terrain_set: 0,
    terrain: 0,
  });
  const row = await occupied(client, LAYER);
  // A path connects successive cells, so the ends face inward and the middles
  // face both ways: left-right tiles, not the isolated tile.
  record(
    "terrain_path_connects_successive_cells",
    row.size === 4 &&
      row.get("0,0") === `${ATLAS_OF(1).x},${ATLAS_OF(1).y}` &&
      row.get("1,0") === `${ATLAS_OF(5).x},${ATLAS_OF(5).y}` &&
      path.changed_count === 4,
    `(0,0) faces right, (1,0) faces left and right: ${[...row.entries()].map(([c, a]) => `${c}=>${a}`).join(" ")}`,
  );
}

/**
 * Clearing a layer bigger than the paint cap.
 *
 * Every other edit-time write records one queued method pair per cell, and is
 * capped at MAX_PAINT_CELLS so a single action cannot queue an unbounded number
 * of them. Routing `clear` through that path made it refuse any layer over
 * 64x64 -- an ordinary level -- while the game half's `clear` accepted it, so
 * the two halves of one op set would have disagreed on real input. `clear` takes
 * the layer's `tile_map_data` byte array instead: one property pair, whatever
 * the size, and an exact restore.
 */
async function largeClearChecks(client: Client): Promise<void> {
  console.log("\nClearing a layer larger than the paint cap ...");
  await clearLayer(client, LAYER);
  // 4900 cells, painted in two calls because each one is under the cap.
  for (const y of [0, 35]) {
    await callJson(client, "gd_scene_tilemap", {
      op: "rect",
      node_path: LAYER,
      region: { x: 0, y, w: 70, h: 35 },
      atlas_coords: [PLAIN.x, PLAIN.y],
    });
  }
  const before = await occupied(client, LAYER);
  const cleared = await callJson(client, "gd_scene_tilemap", { op: "clear", node_path: LAYER });
  const after = await occupied(client, LAYER);
  record(
    "clear_works_on_a_layer_over_the_paint_cap",
    before.size === 4900 && after.size === 0 && cleared.changed_count === 4900 && cleared.undoable === true,
    `cleared ${cleared.changed_count} cells (cap is 4096) with undoable=${cleared.undoable}`,
  );

  await callJson(client, "gd_undo", {});
  const restored = await occupied(client, LAYER);
  const identical =
    restored.size === before.size && [...before.keys()].every((c) => restored.get(c) === before.get(c));
  record(
    "undo_restores_a_cleared_layer_exactly",
    identical,
    identical
      ? "all 4900 cells came back with the tiles they held"
      : `${restored.size} of ${before.size} cells came back`,
  );
  await clearLayer(client, LAYER);
}

async function persistenceChecks(client: Client): Promise<void> {
  console.log("\nSaving the scene ...");
  await clearLayer(client, LAYER);
  await clearLayer(client, SCRATCH);
  await callJson(client, "gd_scene_tilemap", {
    op: "rect",
    node_path: LAYER,
    region: { x: 2, y: 2, w: 3, h: 2 },
    atlas_coords: [ATLAS_OF(6).x, ATLAS_OF(6).y],
  });
  await callJson(client, "gd_scene_save", {});
  const onDisk = readFileSync(join(exampleProject, "phase23.tscn"), "utf8");
  const tilesSection = onDisk.slice(onDisk.indexOf('[node name="Tiles"'));
  const hasData = /tile_map_data\s*=\s*PackedByteArray/.test(tilesSection);
  record(
    "painted_cells_reach_the_saved_scene_file",
    hasData,
    hasData
      ? "phase23.tscn holds tile_map_data on the Tiles node after gd_scene_save"
      : `no tile_map_data in the saved Tiles node: ${tilesSection.slice(0, 160)}`,
  );

  // Re-open from disk and read the cells back, which is what "saved" has to
  // mean: the file check above proves bytes were written, not that they are the
  // cells that were painted.
  await callJson(client, "gd_scene_open", { path: SCENE });
  const reopened = await occupied(client, LAYER);
  const expected = ["2,2", "3,2", "4,2", "2,3", "3,3", "4,3"];
  record(
    "the_reopened_scene_holds_the_same_cells",
    reopened.size === 6 && expected.every((c) => reopened.get(c) === `${ATLAS_OF(6).x},${ATLAS_OF(6).y}`),
    `reopened scene holds ${reopened.size} cells: ${[...reopened.keys()].sort().join(" ")}`,
  );
}

async function refusalChecks(client: Client): Promise<void> {
  console.log("\nGridMap refusals ...");
  const refused = await callError(client, "gd_scene_tilemap", {
    op: "line",
    node_path: "Grid",
    from: [0, 0],
    to: [3, 0],
  });
  record(
    "a_gridmap_refuses_a_paint_op_by_name",
    refused.includes("TileMapLayer") && refused.includes("invalid_args"),
    `refused with: ${refused.slice(0, 120)}`,
  );

  // The cell ops still work there, so the refusal is about the op and not about
  // the tool having lost its GridMap half.
  const grid = await callJson(client, "gd_scene_tilemap", {
    op: "get_cell",
    node_path: "Grid",
    coords: [0, 0, 0],
  });
  record(
    "a_gridmap_still_answers_the_cell_ops",
    grid.empty === true && grid.item === -1,
    `get_cell on the GridMap returned item=${grid.item}, empty=${grid.empty}`,
  );
}

async function cleanUp(client: Client): Promise<void> {
  // Leave the fixture scene as it is checked in, so a rerun starts where this
  // run did and the saved-scene check means the same thing next time.
  await clearLayer(client, LAYER).catch(() => {});
  await clearLayer(client, SCRATCH).catch(() => {});
  await callJson(client, "gd_scene_save", {}).catch(() => {});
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
  const editor = spawnEditor(godot, RUNTIME_DIR);
  let client: Client | null = null;
  try {
    const endpoint = await waitForEditor(RUNTIME_DIR, 60_000);
    record("editor_bound", true, `editor bridge bound at ${endpointKey(endpoint)}`);
    client = await connectBroker(RUNTIME_DIR);
    await assertEvalIsGone(client);

    // The scene is opened before the fixture is graded, not after, and it is
    // opened only once the editor can actually resolve it. Both halves of
    // that matter on a cold project and neither shows up on a warm one, so
    // this is the ordering CI needs and a developer machine never asks for
    // (example-project/.godot is gitignored: CI is always cold, a developer
    // machine is cold exactly once). See docs/api-gaps.md.
    await openSceneWhenReady(client, SCENE, LAYER);

    console.log("\nFixture ...");
    await fixtureChecks(client);
    await geometryChecks(client);
    await undoChecks(client);
    await patternChecks(client);
    await terrainChecks(client);
    await largeClearChecks(client);
    await persistenceChecks(client);
    await refusalChecks(client);
    await cleanUp(client);
  } finally {
    await client?.callTool({ name: "gd_editor_quit", arguments: {} }).catch(() => {});
    await client?.close().catch(() => {});
    killTree(editor);
    await editor.exited.catch(() => {});
    rmSync(RUNTIME_DIR, { recursive: true, force: true });
  }

  console.log("\n=== Phase 23 acceptance summary ===");
  for (const c of checks) {
    console.log(`  ${c.pass ? "PASS" : "FAIL"}  ${c.name}`);
  }
  const failed = checks.filter((c) => !c.pass);
  if (failed.length > 0) {
    console.log(`\n${failed.length} check(s) failed.`);
    process.exit(1);
  }
  console.log("\nAll phase 23 checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
