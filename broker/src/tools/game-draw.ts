// gd_draw: the CanvasItem draw verbs against a node in the running game
// (whitepaper section 8 "canvas layers and drawing", phase 24).
//
// Distinct from gd_render debug_draw rather than replacing it. debug_draw is a
// transient bridge-owned overlay under the scene root, with durations and a 3D
// half; it draws beside a node. gd_draw draws *on* one: the commands live in a
// bridge-owned child of the target, so the coordinates are the target's local
// space and the drawing follows its transform, visibility and clip, which is
// what _draw() means.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { BridgeManager } from "../bridge-manager.ts";
import { type Timeouts, makeGameTool } from "../tool-helpers.ts";

// One op per engine verb rather than a kind discriminator, matching gd_tilemap.
// The parameters are not uniform across them -- draw_polygon has no width and
// no antialiased -- so the bridge refuses an argument the op does not have
// instead of dropping it.
const OPS = [
  "line",
  "dashed_line",
  "polyline",
  "polyline_colors",
  "multiline",
  "multiline_colors",
  "arc",
  "circle",
  "ellipse",
  "ellipse_arc",
  "rect",
  "polygon",
  "colored_polygon",
  "string",
  "texture_rect",
  "set_transform",
  "batch",
  "list",
  "clear",
] as const;

export function registerGameDrawTools(server: McpServer, manager: BridgeManager, timeouts?: Timeouts): void {
  const gameTool = makeGameTool(server, manager, timeouts);

  gameTool(
    "gd_draw",
    "Custom 2D drawing on a CanvasItem in the running game: the CanvasItem draw verbs, in the node's own local space, persisting across redraws. batch applies many in one call and one frame. Use gd_render debug_draw instead for a transient screen-space overlay or for 3D.",
    {
      op: z
        .enum(OPS)
        .describe(
          "Shapes: line, dashed_line, polyline, polyline_colors, multiline, multiline_colors, arc, circle, ellipse, ellipse_arc, rect, polygon, colored_polygon. Also string, texture_rect, set_transform. batch draws a list in one call; list reads back what is held; clear removes it.",
        ),
      node_path: z
        .string()
        .describe("Absolute path to a CanvasItem (Node2D or Control) in the running game. Drawing attaches a ConduitCanvasDraw child to it."),
      commands: z
        .array(z.any())
        .describe("batch: ordered {op, ...} entries, each shaped like a single call. Parsed in full before any is drawn, so a bad entry draws nothing.")
        .optional(),
      replace: z.boolean().describe("batch: clear what is held first, so the new list replaces it in one frame (default false, which appends).").optional(),
      from: z.any().describe("Segment start {x,y} (line, dashed_line).").optional(),
      to: z.any().describe("Segment end {x,y} (line, dashed_line).").optional(),
      points: z
        .array(z.any())
        .describe("Vertices, each {x,y} or [x,y] (polyline, multiline, polygon, colored_polygon and their _colors forms). multiline takes disconnected pairs.")
        .optional(),
      colors: z
        .array(z.any())
        .describe("One colour per point, for polyline_colors, multiline_colors, and polygon. A count that does not match the points is refused.")
        .optional(),
      color: z.any().describe("Colour {r,g,b,a} (default white). Also the text colour for string.").optional(),
      position: z.any().describe("Circle or ellipse centre (draw_circle names it position, not center), text origin for string, and the offset for set_transform.").optional(),
      center: z.any().describe("Arc or ellipse_arc centre {x,y}.").optional(),
      radius: z.number().describe("Circle or arc radius.").optional(),
      major: z.number().describe("Ellipse semi-major axis (ellipse, ellipse_arc).").optional(),
      minor: z.number().describe("Ellipse semi-minor axis (ellipse, ellipse_arc).").optional(),
      start_angle: z.number().describe("Arc start angle in radians.").optional(),
      end_angle: z.number().describe("Arc end angle in radians.").optional(),
      point_count: z.number().int().min(2).describe("Segments approximating an arc (default 32); higher is smoother.").optional(),
      rect: z.any().describe("{x,y,w,h} or {position,size} (rect, texture_rect).").optional(),
      filled: z.boolean().describe("Solid (default) or an outline of width (circle, ellipse, rect).").optional(),
      width: z
        .number()
        .describe("Stroke width; negative (the default) draws thin primitives that stay thin when the node is scaled. Only effective when filled is false.")
        .optional(),
      antialiased: z
        .boolean()
        .describe("Feather the outline (default false); only effective for positive width. Not offered by polygon or colored_polygon, which refuse it: use gd_render viewport_set msaa_2d for those.")
        .optional(),
      dash: z.number().describe("Dash length in pixels (dashed_line, default 2).").optional(),
      aligned: z.boolean().describe("dashed_line: begin and end exactly at from and to (default true).").optional(),
      text: z.string().describe("The string to draw (string).").optional(),
      font: z.string().describe("res:// path to a Font (string). Defaults to the project fallback font.").optional(),
      font_size: z.number().int().min(1).describe("Text size in pixels (string, default 16).").optional(),
      texture: z.string().describe("res:// path to a Texture2D (texture_rect).").optional(),
      tile: z.boolean().describe("texture_rect: repeat the texture across the rect instead of stretching it (default false).").optional(),
      modulate: z.any().describe("texture_rect: colour the texture is multiplied by (default white).").optional(),
      transpose: z.boolean().describe("texture_rect: swap the texture's X and Y (default false).").optional(),
      rotation: z.number().describe("set_transform: rotation in radians applied to later commands (default 0).").optional(),
      scale: z.any().describe("set_transform: scale {x,y} applied to later commands (default 1,1).").optional(),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  );
}
