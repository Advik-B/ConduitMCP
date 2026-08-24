#!/usr/bin/env bun
// Phase 24 live acceptance runner: drawing on a node, not beside one.
//
// `gd_render debug_draw` could always put five primitives on a bridge-owned
// node under the scene root, which is what graded `t2:custom_draw` "eval only":
// the tutorial's subject is a node drawing itself, in its own local space, and
// an overlay parked at the root reaches none of that.
//
// Every check here is chosen so a wrong-but-plausible implementation fails
// rather than passes. Two carry the design:
//
//   - the local-space check draws under a deliberately shifted parent, so an
//     implementation that kept debug_draw's screen-space overlay puts the
//     colour somewhere on screen and still fails;
//   - the persistence check fires `queue_redraw`, which is measured to erase a
//     drawing made the other way this could have been built --
//     `RenderingServer.canvas_item_add_*` straight onto the target's own canvas
//     item. That mechanism is exercised here too, so the measurement the design
//     rests on is pinned from outside: an engine that stopped erasing it, or
//     started erasing the overlay, fails loudly instead of drifting.
//
// This phase needs a real display -- Xvfb on Linux, native on Windows and
// macOS -- because a headless Godot's dummy renderer has no framebuffer to read
// pixels out of. That is why it is not in `ci:phases`, which omits phase6,
// phase18 and phase20 for the same reason.
//
// Pixels come back through verbs that already existed: get_viewport,
// get_texture, RenderingServer.frame_post_draw, get_image, get_pixel. Nothing
// here is eval in disguise.
//
// Run with `bun tests/evals/phase24_canvas_draw.ts` (needs GODOT_BIN).

import { mkdirSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";

import { BridgeClient } from "../../broker/src/ipc-client.ts";
import {
  conduitEnv,
  godotCommand,
  killTree,
  repoRoot,
  resolveGodot,
  runtimeDir,
  waitForGameEndpoint,
} from "./harness.ts";

const RUNTIME_DIR = runtimeDir("p24");
const STDERR_LOG = join(RUNTIME_DIR, "game.stderr.log");

const TARGET = "/root/Phase24/Shifted/Target";
const PANEL = "/root/Phase24/Panel";
const BOOKKEEPING = "/root/Phase24/Bookkeeping";
// The fixture puts Target under a parent at this offset and the Control at this
// rect origin. Both are non-zero on purpose: with a shift of (0,0) a
// screen-space implementation would pass the local-space check by accident.
const SHIFT = { x: 400, y: 250 };
const PANEL_ORIGIN = { x: 700, y: 100 };
const BACKDROP = { r: 0, g: 0, b: 0.5 };

const RED = { r: 1, g: 0, b: 0, a: 1 };
const GREEN = { r: 0, g: 1, b: 0, a: 1 };
const WHITE = { r: 1, g: 1, b: 1, a: 1 };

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

let bridge: BridgeClient;
const call = (tool: string, args: Record<string, unknown> = {}, ms = 20_000): Promise<any> =>
  bridge.request(tool, args, ms);

async function callExpectingError(tool: string, args: Record<string, unknown>): Promise<string> {
  try {
    const result = await call(tool, args);
    return `NO ERROR: ${JSON.stringify(result).slice(0, 160)}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function run(cmd: string[], cwd: string): Promise<number> {
  return Bun.spawn(cmd, { cwd, stdout: "inherit", stderr: "inherit" }).exited;
}

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

// One image handle per sample, because a ViewportTexture image is a copy taken
// at the moment it is asked for; reusing one would read a stale frame and make
// every check after the first meaningless.
let image: string | null = null;
async function grabFrame(): Promise<void> {
  await call("gd_wait_frames", { frames: 2 }, 30_000);
  const viewport = await call("gd_node_call", { target: TARGET, method: "get_viewport", capture: true });
  const texture = await call("gd_node_call", { target: viewport.handle, method: "get_texture", capture: true });
  await call("gd_signal", { target: "singleton:RenderingServer", op: "await", signal: "frame_post_draw" }, 30_000);
  const grabbed = await call("gd_node_call", { target: texture.handle, method: "get_image", capture: true });
  if (typeof grabbed.handle !== "string") {
    throw new Error(`get_image returned no handle: ${JSON.stringify(grabbed)}`);
  }
  image = grabbed.handle;
}

async function pixel(x: number, y: number): Promise<Rgba> {
  const got = await call("gd_node_call", { target: image, method: "get_pixel", args: [Math.round(x), Math.round(y)] });
  return got.result as Rgba;
}

const near = (a: number, b: number): boolean => Math.abs(a - b) <= 0.02;
const isColor = (got: Rgba, want: { r: number; g: number; b: number }): boolean =>
  near(got.r, want.r) && near(got.g, want.g) && near(got.b, want.b);
const isBackdrop = (got: Rgba): boolean => isColor(got, BACKDROP);
const show = (got: Rgba): string => `(${got.r.toFixed(2)}, ${got.g.toFixed(2)}, ${got.b.toFixed(2)})`;

async function clearAll(): Promise<void> {
  await call("gd_draw", { op: "clear", node_path: TARGET });
  await call("gd_draw", { op: "clear", node_path: PANEL });
}

// The claim the whole design rests on: coordinates are the target's local
// space, so they land where the parent transform puts them. A screen-space
// overlay draws the same colour at the same numbers and fails here.
async function localSpaceChecks(): Promise<void> {
  console.log("\n== local space ==");
  await clearAll();
  await call("gd_draw", {
    op: "rect",
    node_path: TARGET,
    rect: { x: 0, y: 0, w: 60, h: 60 },
    color: RED,
  });
  await grabFrame();
  const inLocal = await pixel(SHIFT.x + 30, SHIFT.y + 30);
  const atOrigin = await pixel(30, 30);
  record(
    "coordinates_are_the_targets_local_space",
    isColor(inLocal, RED),
    `(${SHIFT.x + 30}, ${SHIFT.y + 30}) is ${show(inLocal)}, where the parent transform puts local (30, 30)`,
  );
  record(
    "nothing_is_drawn_in_screen_space",
    isBackdrop(atOrigin),
    `viewport (30, 30) is still ${show(atOrigin)}; a screen-space overlay would have painted it`,
  );

  // A Control is the other kind of CanvasItem, and its draw origin is the
  // top-left of its rect rather than its parent's origin.
  await call("gd_draw", { op: "rect", node_path: PANEL, rect: { x: 0, y: 0, w: 40, h: 40 }, color: GREEN });
  await grabFrame();
  const inPanel = await pixel(PANEL_ORIGIN.x + 20, PANEL_ORIGIN.y + 20);
  record(
    "a_control_draws_from_its_rect_origin",
    isColor(inPanel, GREEN),
    `(${PANEL_ORIGIN.x + 20}, ${PANEL_ORIGIN.y + 20}) is ${show(inPanel)}`,
  );
}

// The reason the commands live in a bridge-owned child rather than going
// straight onto the target's canvas item. Both mechanisms are driven here, so
// the measurement in docs/api-gaps.md is pinned rather than asserted once and
// trusted forever.
async function persistenceChecks(): Promise<void> {
  console.log("\n== persistence across a redraw ==");
  await clearAll();
  await call("gd_draw", { op: "rect", node_path: TARGET, rect: { x: 0, y: 0, w: 60, h: 60 }, color: RED });
  await call("gd_node_call", { target: TARGET, method: "queue_redraw" });
  await grabFrame();
  const survived = await pixel(SHIFT.x + 30, SHIFT.y + 30);
  record(
    "a_drawing_survives_the_targets_redraw",
    isColor(survived, RED),
    `still ${show(survived)} after queue_redraw on the target`,
  );

  await call("gd_node_set_property", { target: TARGET, property: "visible", value: false });
  await call("gd_wait_frames", { frames: 2 }, 30_000);
  await call("gd_node_set_property", { target: TARGET, property: "visible", value: true });
  await grabFrame();
  const afterHide = await pixel(SHIFT.x + 30, SHIFT.y + 30);
  record(
    "a_drawing_survives_hide_and_show",
    isColor(afterHide, RED),
    `still ${show(afterHide)} after the target was hidden and shown`,
  );

  // The rejected mechanism, exercised so the engine behaviour that rejected it
  // stays measured. If a future Godot stopped erasing these, the direct path
  // would become viable and this failure is the notice.
  await clearAll();
  const canvasItem = (await call("gd_node_call", { target: TARGET, method: "get_canvas_item" })).result;
  const addDirect = async () =>
    call("gd_node_call", {
      target: "singleton:RenderingServer",
      method: "canvas_item_add_rect",
      args: [canvasItem, { __type: "Rect2", position: { x: 0, y: 0 }, size: { x: 60, y: 60 } }, { __type: "Color", ...RED }],
    });
  await addDirect();
  await grabFrame();
  const directDrew = await pixel(SHIFT.x + 30, SHIFT.y + 30);
  await call("gd_node_call", { target: TARGET, method: "queue_redraw" });
  await grabFrame();
  const directGone = await pixel(SHIFT.x + 30, SHIFT.y + 30);
  record(
    "the_direct_canvas_item_path_still_loses_its_commands",
    isColor(directDrew, RED) && isBackdrop(directGone),
    `RenderingServer.canvas_item_add_rect drew ${show(directDrew)} and queue_redraw left ${show(directGone)}; this is why gd_draw owns a child instead`,
  );
  await clearAll();
}

// An implementation that ignored `filled` would pass any "the colour is
// present" assertion, so the same rectangle is drawn both ways and the centre
// has to differ.
async function outlineChecks(): Promise<void> {
  console.log("\n== filled and unfilled ==");
  const rect = { x: 0, y: 0, w: 80, h: 80 };
  await clearAll();
  await call("gd_draw", { op: "rect", node_path: TARGET, rect, color: RED, filled: false, width: 6 });
  await grabFrame();
  const hollowCentre = await pixel(SHIFT.x + 40, SHIFT.y + 40);

  // The stroke's alignment on the edge is the engine's business, so the border
  // is found rather than assumed: some pixel along the top edge must be red.
  let border: Rgba | null = null;
  for (const offset of [0, 1, 2, 3, 4, 5]) {
    const sample = await pixel(SHIFT.x + 40, SHIFT.y + offset);
    if (isColor(sample, RED)) {
      border = sample;
      break;
    }
  }

  await clearAll();
  await call("gd_draw", { op: "rect", node_path: TARGET, rect, color: RED, filled: true });
  await grabFrame();
  const solidCentre = await pixel(SHIFT.x + 40, SHIFT.y + 40);

  record(
    "filled_false_leaves_the_interior_alone",
    isBackdrop(hollowCentre) && isColor(solidCentre, RED),
    `the same rect leaves its centre ${show(hollowCentre)} unfilled and ${show(solidCentre)} filled`,
  );
  record(
    "filled_false_still_draws_the_border",
    border !== null,
    border ? `the top edge is ${show(border)}` : "no red pixel anywhere along the top edge",
  );
  await clearAll();
}

// The phase-23 lesson: a tool that appends one primitive per call is the defect
// this phase exists to fix, so the batch has to be one call and one frame.
async function batchChecks(): Promise<void> {
  console.log("\n== batch ==");
  await clearAll();
  const first = await call("gd_draw", {
    op: "batch",
    node_path: TARGET,
    commands: [
      { op: "rect", rect: { x: 0, y: 0, w: 40, h: 40 }, color: RED },
      { op: "circle", position: { x: 120, y: 20 }, radius: 18, color: GREEN },
      { op: "line", from: { x: 0, y: 90 }, to: { x: 150, y: 90 }, color: WHITE, width: 5 },
    ],
  });
  record("batch_reports_what_it_drew", first.drawn === 3 && first.count === 3, `drawn ${first.drawn}, held ${first.count}`);

  await grabFrame();
  const rectPixel = await pixel(SHIFT.x + 20, SHIFT.y + 20);
  const circlePixel = await pixel(SHIFT.x + 120, SHIFT.y + 20);
  record(
    "every_command_in_the_batch_reached_the_frame",
    isColor(rectPixel, RED) && isColor(circlePixel, GREEN),
    `rect ${show(rectPixel)}, circle ${show(circlePixel)}`,
  );

  // replace has to swap the whole list in one frame: an implementation that
  // appended would leave the red rect on screen next to the new green one.
  const replaced = await call("gd_draw", {
    op: "batch",
    node_path: TARGET,
    replace: true,
    commands: [{ op: "rect", rect: { x: 200, y: 0, w: 40, h: 40 }, color: GREEN }],
  });
  await grabFrame();
  const held = await call("gd_draw", { op: "list", node_path: TARGET });
  const oldRect = await pixel(SHIFT.x + 20, SHIFT.y + 20);
  const newRect = await pixel(SHIFT.x + 220, SHIFT.y + 20);
  record(
    "replace_swaps_the_whole_list",
    held.count === 1 && replaced.replaced === true && isBackdrop(oldRect) && isColor(newRect, GREEN),
    `list holds ${held.count}; the previous rect is ${show(oldRect)} and the new one ${show(newRect)}`,
  );
  record(
    "list_reports_the_command_with_its_defaults",
    held.commands?.[0]?.op === "rect" && held.commands?.[0]?.filled === true,
    `list -> ${JSON.stringify(held.commands?.[0] ?? null).slice(0, 120)}`,
  );

  // A batch with a bad entry must draw nothing, not a prefix.
  const before = (await call("gd_draw", { op: "list", node_path: TARGET })).count;
  const refused = await callExpectingError("gd_draw", {
    op: "batch",
    node_path: TARGET,
    commands: [
      { op: "rect", rect: { x: 300, y: 0, w: 20, h: 20 }, color: RED },
      { op: "circle", position: { x: 0, y: 0 } },
    ],
  });
  const after = (await call("gd_draw", { op: "list", node_path: TARGET })).count;
  await grabFrame();
  const prefixPixel = await pixel(SHIFT.x + 310, SHIFT.y + 10);
  record(
    "a_bad_entry_makes_the_whole_batch_draw_nothing",
    before === after && isBackdrop(prefixPixel) && refused.includes("command 1"),
    `held ${before} -> ${after}, the first entry left ${show(prefixPixel)}: ${refused.slice(0, 110)}`,
  );
  await clearAll();
}

// Refusal rather than truncation. Each of these would otherwise be a silent
// claim that the engine does something it does not.
async function refusalChecks(): Promise<void> {
  console.log("\n== refusals ==");
  const triangle = [
    { x: 0, y: 0 },
    { x: 60, y: 0 },
    { x: 60, y: 60 },
  ];

  const mismatched = await callExpectingError("gd_draw", {
    op: "polygon",
    node_path: TARGET,
    points: triangle,
    colors: [RED, GREEN],
  });
  record(
    "a_colour_per_point_is_required",
    mismatched.includes("3 points, 2 colours"),
    mismatched.slice(0, 120),
  );

  // draw_polygon in 4.7 has no antialiased parameter. Accepting and dropping it
  // would advertise antialiasing the engine will not do.
  const notAParameter = await callExpectingError("gd_draw", {
    op: "polygon",
    node_path: TARGET,
    points: triangle,
    colors: [RED, RED, RED],
    antialiased: true,
  });
  record(
    "polygon_refuses_a_parameter_4_7_does_not_have",
    notAParameter.includes("antialiased") && notAParameter.includes("not an argument"),
    notAParameter.slice(0, 130),
  );

  // A plain Node, not the scene root: the root here is a Node2D and so is a
  // CanvasItem, which would have made this check pass against a tool that never
  // looked at the class at all.
  const wrongNode = await callExpectingError("gd_draw", {
    op: "rect",
    node_path: BOOKKEEPING,
    rect: { x: 0, y: 0, w: 1, h: 1 },
  });
  record(
    "a_non_canvasitem_is_refused_by_class",
    wrongNode.includes("CanvasItem") || wrongNode.includes("Node2D"),
    wrongNode.slice(0, 130),
  );

  const badFont = await callExpectingError("gd_draw", {
    op: "string",
    node_path: TARGET,
    position: { x: 0, y: 0 },
    text: "x",
    font: "res://no_such_font.tres",
  });
  record("a_missing_font_is_an_error_not_a_silent_no_op", badFont.includes("no_such_font"), badFont.slice(0, 130));

  const overCap = await callExpectingError("gd_draw", {
    op: "batch",
    node_path: TARGET,
    commands: Array.from({ length: 5000 }, (_, i) => ({
      op: "line",
      from: { x: i, y: 0 },
      to: { x: i, y: 1 },
      color: RED,
    })),
  });
  record("over_the_cap_is_refused_with_the_number", overCap.includes("4096"), overCap.slice(0, 130));
  await clearAll();
}

// The Drawing text heading. No font asked for means the project fallback, which
// is exactly what the engine's own draw_string example uses.
async function textChecks(): Promise<void> {
  console.log("\n== text ==");
  await clearAll();
  await call("gd_draw", {
    op: "string",
    node_path: TARGET,
    position: { x: 10, y: 40 },
    text: "Conduit",
    font_size: 48,
    color: WHITE,
  });
  await grabFrame();
  let inked = 0;
  for (let x = 10; x < 130; x += 4) {
    for (let y = 10; y < 45; y += 4) {
      const sample = await pixel(SHIFT.x + x, SHIFT.y + y);
      if (!isBackdrop(sample)) inked += 1;
    }
  }
  record(
    "text_draws_with_the_fallback_font_when_none_is_named",
    inked > 4,
    `${inked} sampled pixels differ from the backdrop above the text baseline`,
  );
  await clearAll();
}

// set_transform is the only claimed member whose failure no other check can
// see: it changes where *later* commands land, and nothing else in this file
// puts a shape after one. A no-op implementation passes everything above.
async function transformChecks(): Promise<void> {
  console.log("\n== set_transform ==");
  await clearAll();
  await call("gd_draw", {
    op: "batch",
    node_path: TARGET,
    commands: [
      { op: "set_transform", position: { x: 100, y: 0 } },
      { op: "rect", rect: { x: 0, y: 0, w: 20, h: 20 }, color: RED },
    ],
  });
  await grabFrame();
  const shifted = await pixel(SHIFT.x + 110, SHIFT.y + 10);
  const unshifted = await pixel(SHIFT.x + 10, SHIFT.y + 10);
  record(
    "set_transform_moves_the_commands_after_it",
    isColor(shifted, RED) && isBackdrop(unshifted),
    `local (10, 10) drew at +100 as ${show(shifted)}, and its unshifted position is ${show(unshifted)}`,
  );
  await clearAll();
}

// clear takes the overlay out of the tree, and the engine's free is deferred to
// the end of the frame. A draw issued in between must not append to a node on
// its way out: that would answer with a success and lose the drawing a frame
// later, which is the same silent-loss failure that ruled out the direct
// canvas-item path.
async function clearThenDrawChecks(): Promise<void> {
  console.log("\n== drawing straight after a clear ==");
  await call("gd_draw", { op: "line", node_path: TARGET, from: { x: 0, y: 0 }, to: { x: 10, y: 10 }, color: GREEN });
  // Issued without awaiting the clear, so both can land in one drain of the
  // dispatcher's per-frame command budget. Awaiting in between would let the
  // deferred free run first and make this check pass on scheduling rather than
  // on the handler detaching the overlay.
  const cleared = call("gd_draw", { op: "clear", node_path: TARGET });
  const redrawn = call("gd_draw", { op: "rect", node_path: TARGET, rect: { x: 0, y: 0, w: 30, h: 30 }, color: RED });
  await Promise.all([cleared, redrawn]);
  await grabFrame();
  const drawn = await pixel(SHIFT.x + 15, SHIFT.y + 15);
  const held = await call("gd_draw", { op: "list", node_path: TARGET });
  record(
    "a_draw_immediately_after_clear_survives",
    isColor(drawn, RED) && held.count === 1,
    `${show(drawn)} with ${held.count} command held`,
  );
  await clearAll();
}

// The overlay is a node, so it is visible to the tree tools; clear must take it
// away again rather than leaving a stray child behind.
async function lifecycleChecks(): Promise<void> {
  console.log("\n== overlay lifecycle ==");
  await call("gd_draw", { op: "line", node_path: TARGET, from: { x: 0, y: 0 }, to: { x: 10, y: 10 }, color: RED });
  const withOverlay = await call("gd_find_nodes", { name_pattern: "ConduitCanvasDraw" });
  await call("gd_draw", { op: "clear", node_path: TARGET });
  await call("gd_wait_frames", { frames: 2 }, 30_000);
  const afterClear = await call("gd_find_nodes", { name_pattern: "ConduitCanvasDraw" });
  record(
    "clear_takes_the_overlay_back_out_of_the_tree",
    (withOverlay.items?.length ?? 0) === 1 && (afterClear.items?.length ?? 0) === 0,
    `${withOverlay.items?.length ?? 0} overlay while drawn, ${afterClear.items?.length ?? 0} after clear`,
  );
  const emptyList = await call("gd_draw", { op: "list", node_path: TARGET });
  record(
    "list_on_an_undrawn_node_is_empty_rather_than_an_error",
    emptyList.count === 0,
    `count ${emptyList.count}`,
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
  const stderrFd = openSync(STDERR_LOG, "w");

  console.log("\nLaunching the phase24 fixture with a display ...");
  const game = Bun.spawn(
    godotCommand(godot, ["--path", "example-project", "res://phase24.tscn"], true),
    { cwd: repoRoot, env: conduitEnv(RUNTIME_DIR), stdout: "ignore", stderr: stderrFd },
  );

  try {
    const endpoint = await waitForGameEndpoint(RUNTIME_DIR, 60_000);
    if (!endpoint) {
      throw new Error("game bridge endpoint never appeared");
    }
    bridge = new BridgeClient({ endpoint, defaultTimeoutMs: 20_000 });
    await bridge.connect();
    await bridge.waitForHello(10_000);
    record("game_bound", true, "game bridge answered hello");

    // Proves the readback itself before anything is drawn through it: a chain
    // that returned a blank image would make every check below vacuous.
    await grabFrame();
    const backdrop = await pixel(50, 50);
    record(
      "the_frame_read_back_is_the_real_one",
      isBackdrop(backdrop),
      `(50, 50) is ${show(backdrop)}, the colour the fixture paints`,
    );

    await localSpaceChecks();
    await persistenceChecks();
    await outlineChecks();
    await batchChecks();
    await refusalChecks();
    await textChecks();
    await transformChecks();
    await clearThenDrawChecks();
    await lifecycleChecks();
  } finally {
    bridge?.close();
    killTree(game);
    await game.exited.catch(() => {});
    rmSync(RUNTIME_DIR, { recursive: true, force: true });
  }

  console.log("\n=== Phase 24 acceptance summary ===");
  for (const check of checks) {
    console.log(`  ${check.pass ? "PASS" : "FAIL"}  ${check.name}`);
  }
  const failed = checks.filter((check) => !check.pass);
  if (failed.length > 0) {
    console.log(`\n${failed.length} check(s) failed.`);
    process.exit(1);
  }
  console.log("\nAll phase 24 checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
