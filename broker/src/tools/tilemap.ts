// gd_tilemap and gd_scene_tilemap: TileMapLayer and GridMap cells, plus the
// paint ops (whitepaper section 8 "2D and 3D systems"; phase 8 cells, phase 23
// painting).
//
// One op set under two names, the way gd_object and gd_scene_object already
// split one handler. The broker routes one MCP tool to one bridge, so a target
// grammar cannot reach the edited scene from a game tool: painting tiles that
// get saved in a scene needs its own registration. The editor half wraps every
// write in an undo action; the game half cannot, and says undoable: false.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { BridgeManager } from "../bridge-manager.ts";
import { type Timeouts, makeEditorTool, makeGameTool } from "../tool-helpers.ts";

const OPS = [
  "get_cell",
  "set_cell",
  "erase_cell",
  "used_cells",
  "used_rect",
  "clear",
  "paint",
  "line",
  "rect",
  "bucket_fill",
  "scatter",
  "pattern_get",
  "pattern_set",
  "terrain_connect",
  "terrain_path",
  "fix_invalid_tiles",
] as const;

// Shared so the two registrations cannot drift into meaning different things.
// Per-op detail lives in the field describes rather than the tool description,
// which broker/tests/tools.test.ts bounds at 400 characters.
function schema(nodePathDescription: string) {
  return {
    op: z.enum(OPS).describe(
      "Cells: get_cell, set_cell, erase_cell, used_cells, used_rect, clear. Paint (TileMapLayer only): paint (explicit cells), line, rect, bucket_fill, scatter, pattern_get, pattern_set, terrain_connect, terrain_path, fix_invalid_tiles.",
    ),
    node_path: z.string().describe(nodePathDescription),
    coords: z
      .any()
      .describe("Cell {x,y} (TileMapLayer) or {x,y,z} (GridMap). Also the fill origin for bucket_fill and the paste position for pattern_set.")
      .optional(),
    cells: z
      .array(z.any())
      .describe("Cells for paint, scatter, terrain_connect, terrain_path, and pattern_get. Each is [x,y], {x,y}, or {coords,source_id,atlas_coords,alternative_tile} to give that one cell its own tile.")
      .optional(),
    from: z.any().describe("Line start cell {x,y}.").optional(),
    to: z.any().describe("Line end cell {x,y}.").optional(),
    source_id: z
      .number()
      .int()
      .describe("TileSet source id for the tile being written (default 0). -1 erases, which is how paint and line erase.")
      .optional(),
    atlas_coords: z.any().describe("Atlas tile coordinates {x,y} (default 0,0).").optional(),
    alternative_tile: z.number().int().describe("Alternative tile id (default 0).").optional(),
    item: z.number().int().describe("MeshLibrary item index (GridMap set_cell; -1 clears).").optional(),
    orientation: z.number().int().describe("Cell orientation index (GridMap set_cell, default 0).").optional(),
    region: z
      .any()
      .describe("{x,y,w,h} (2D) or {position,size} (3D), half-open on the far edge. Filters used_cells; defines the area for rect, scatter, and pattern_get; bounds bucket_fill (default: the used rect grown by one).")
      .optional(),
    filled: z.boolean().describe("rect: solid (default) or a one-cell outline.").optional(),
    probability: z.number().min(0).max(1).describe("scatter: chance each candidate cell is painted (default 0.5).").optional(),
    seed: z.number().int().min(0).describe("scatter: seed for the placement (default 0). The same seed gives the same cells.").optional(),
    pattern: z.string().describe("pattern_set: an object:<n> handle returned by pattern_get.").optional(),
    terrain_set: z.number().int().describe("terrain_connect/terrain_path: terrain set index (default 0).").optional(),
    terrain: z.number().int().describe("terrain_connect/terrain_path: terrain index within the set; -1 clears the terrain.").optional(),
    ignore_empty_terrains: z
      .boolean()
      .describe("terrain_connect/terrain_path: ignore empty terrains when fitting tiles (default true).")
      .optional(),
    limit: z.number().int().min(1).max(1024).describe("Page size for used_cells (default 256).").optional(),
    offset: z.number().int().min(0).describe("Start offset from a previous next_offset.").optional(),
  };
}

const ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

export function registerTilemapTools(server: McpServer, manager: BridgeManager, timeouts?: Timeouts): void {
  const gameTool = makeGameTool(server, manager, timeouts);
  const editorTool = makeEditorTool(server, manager, timeouts);

  gameTool(
    "gd_tilemap",
    "TileMapLayer and GridMap cells in the running game, plus the TileMapLayer paint ops (line, rect, bucket_fill, scatter, patterns, terrains) that write many cells in one call. The node's class picks the kind. Writes take effect immediately and are not undoable; use gd_scene_tilemap to paint a scene the editor will save.",
    schema("Absolute path to a TileMapLayer or GridMap node in the running game."),
    ANNOTATIONS,
  );

  editorTool(
    "gd_scene_tilemap",
    "The edit-time twin of gd_tilemap: the same cell and paint ops against a TileMapLayer or GridMap in the edited scene. Every write is one undo action, so gd_undo restores the exact prior cells, including cells that were empty. Follow with gd_scene_save to persist. Paint ops are TileMapLayer only.",
    schema("Path relative to the edited scene root ('.' for the root) of a TileMapLayer or GridMap."),
    ANNOTATIONS,
  );
}
