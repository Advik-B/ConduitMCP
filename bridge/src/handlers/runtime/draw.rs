//! Custom canvas drawing (section 8 "canvas layers and drawing").
//!
//! `gd_render debug_draw` could always put five primitives on a bridge-owned
//! node under the scene root, which is what graded `t2:custom_draw` "eval
//! only": the tutorial's subject is a node drawing *itself*, in its own local
//! space, and an overlay parked at the root reaches none of that. The verbs
//! exist -- `CanvasItem` has about thirty -- they just cannot be called from
//! outside `_draw()`.
//!
//! Two mechanisms could carry them, and the choice was measured rather than
//! assumed (docs/api-gaps.md). `RenderingServer.canvas_item_add_*` on the
//! target's own canvas item does work from outside `_draw()`, and is already in
//! the target's local space, but the engine erases the command list on the next
//! redraw: `queue_redraw` and a visibility toggle both wipe it, with no error.
//! So the commands live in a bridge-owned child instead, which owns its own
//! redraw and re-emits the list every time. As an identity-transform child it
//! inherits the target's transform, visibility and clip, so the coordinates
//! mean what they would mean inside the target's own `_draw()`.
//!
//! The parsing half is deliberately engine-free and works in `(f32, f32)`
//! tuples rather than `Vector2`, the way `handlers::tilemap` writes cells, so
//! `cargo test` pins the per-op argument rules -- including the ones 4.7 does
//! not offer -- with no engine in the process.

use godot::builtin::{Color, PackedColorArray, PackedVector2Array, Rect2, Vector2};
use godot::classes::{CanvasItem, Font, INode2D, Node2D, ResourceLoader, Texture2D, ThemeDb};
use godot::prelude::*;
use serde_json::{json, Map, Value};

use crate::dispatcher::{FrameContext, HandlerOutcome};
use crate::handlers::args::require_str;
use crate::handlers::runtime::support::resolve_node;
use crate::protocol::BridgeError;

/// How many commands one overlay may hold.
///
/// The same reasoning as `tilemap::MAX_PAINT_CELLS`: every command is replayed
/// on every redraw of the target, so an unbounded list is a per-frame cost the
/// caller cannot see coming. Refusing over the cap says no with the number
/// rather than drawing a prefix and reporting success.
pub const MAX_DRAW_COMMANDS: usize = 4096;

/// The bridge-owned child that holds and replays the list.
pub const OVERLAY_NAME: &str = "ConduitCanvasDraw";

/// A point in the target's local space. A tuple, not `Vector2`, so the parsing
/// below is testable without an engine.
pub type Pt = (f32, f32);

/// `[r, g, b, a]`.
pub type Rgba = [f32; 4];

/// `(x, y, w, h)`.
pub type Rect4 = (f32, f32, f32, f32);

/// One drawing command, parsed and validated but not yet drawn.
///
/// The variants mirror the engine's verbs one to one rather than collapsing
/// into a smaller set, because the parameters are not uniform: `draw_polygon`
/// has no `width` and no `antialiased`, and a tool that accepted them here
/// would be claiming something 4.7 does not do.
#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    Line { from: Pt, to: Pt, color: Rgba, width: f32, antialiased: bool },
    DashedLine { from: Pt, to: Pt, color: Rgba, width: f32, dash: f32, aligned: bool, antialiased: bool },
    Polyline { points: Vec<Pt>, color: Rgba, width: f32, antialiased: bool },
    PolylineColors { points: Vec<Pt>, colors: Vec<Rgba>, width: f32, antialiased: bool },
    Multiline { points: Vec<Pt>, color: Rgba, width: f32, antialiased: bool },
    MultilineColors { points: Vec<Pt>, colors: Vec<Rgba>, width: f32, antialiased: bool },
    Arc { center: Pt, radius: f32, start_angle: f32, end_angle: f32, point_count: i32, color: Rgba, width: f32, antialiased: bool },
    Circle { position: Pt, radius: f32, color: Rgba, filled: bool, width: f32, antialiased: bool },
    Ellipse { position: Pt, major: f32, minor: f32, color: Rgba, filled: bool, width: f32, antialiased: bool },
    EllipseArc { center: Pt, major: f32, minor: f32, start_angle: f32, end_angle: f32, point_count: i32, color: Rgba, width: f32, antialiased: bool },
    Rect { rect: Rect4, color: Rgba, filled: bool, width: f32, antialiased: bool },
    Polygon { points: Vec<Pt>, colors: Vec<Rgba> },
    ColoredPolygon { points: Vec<Pt>, color: Rgba },
    Text { font: Option<String>, pos: Pt, text: String, font_size: i32, color: Rgba },
    TextureRect { texture: String, rect: Rect4, tile: bool, modulate: Rgba, transpose: bool },
    SetTransform { position: Pt, rotation: f32, scale: Pt },
}

/// The ops that append a command. `batch`, `list` and `clear` are handled apart.
pub const DRAW_OPS: &[&str] = &[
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
];

const WHITE: Rgba = [1.0, 1.0, 1.0, 1.0];

/// Keys every op tolerates, because they address the call rather than the shape.
const ENVELOPE_KEYS: &[&str] = &["op", "node_path", "target", "commands", "replace"];

fn allowed_keys(op: &str) -> &'static [&'static str] {
    match op {
        "line" => &["from", "to", "color", "width", "antialiased"],
        "dashed_line" => &["from", "to", "color", "width", "dash", "aligned", "antialiased"],
        "polyline" | "multiline" => &["points", "color", "width", "antialiased"],
        "polyline_colors" | "multiline_colors" => &["points", "colors", "width", "antialiased"],
        "arc" => &["center", "radius", "start_angle", "end_angle", "point_count", "color", "width", "antialiased"],
        "circle" => &["position", "radius", "color", "filled", "width", "antialiased"],
        "ellipse" => &["position", "major", "minor", "color", "filled", "width", "antialiased"],
        "ellipse_arc" => {
            &["center", "major", "minor", "start_angle", "end_angle", "point_count", "color", "width", "antialiased"]
        }
        "rect" => &["rect", "color", "filled", "width", "antialiased"],
        "polygon" => &["points", "colors"],
        "colored_polygon" => &["points", "color"],
        "string" => &["font", "position", "text", "font_size", "color"],
        "texture_rect" => &["texture", "rect", "tile", "modulate", "transpose"],
        "set_transform" => &["position", "rotation", "scale"],
        _ => &[],
    }
}

/// Refuse a key this op does not have, naming the ones it does.
///
/// Structural rather than a special case for the two polygon ops, because the
/// failure is the same either way: an argument silently dropped reads as a
/// capability the engine does not provide. `antialiased` on `polygon` is
/// exactly that -- 4.7's `draw_polygon` takes no such parameter, and drawing an
/// aliased polygon while reporting success would be a lie.
fn check_keys(args: &Value, op: &str) -> Result<(), BridgeError> {
    let Some(map) = args.as_object() else {
        return Err(BridgeError::InvalidArgs("arguments must be an object".into()));
    };
    let allowed = allowed_keys(op);
    for key in map.keys() {
        if ENVELOPE_KEYS.contains(&key.as_str()) || allowed.contains(&key.as_str()) {
            continue;
        }
        return Err(BridgeError::InvalidArgs(format!(
            "'{key}' is not an argument of op '{op}'; it takes {}",
            if allowed.is_empty() { "no arguments".to_string() } else { allowed.join(", ") }
        )));
    }
    Ok(())
}

fn number(value: &Value, what: &str) -> Result<f32, BridgeError> {
    value
        .as_f64()
        .map(|n| n as f32)
        .ok_or_else(|| BridgeError::InvalidArgs(format!("{what} must be a number")))
}

fn pt(value: &Value, what: &str) -> Result<Pt, BridgeError> {
    match value {
        Value::Array(items) if items.len() == 2 => {
            Ok((number(&items[0], what)?, number(&items[1], what)?))
        }
        Value::Object(map) => {
            let x = map.get("x").ok_or_else(|| BridgeError::InvalidArgs(format!("{what} needs 'x'")))?;
            let y = map.get("y").ok_or_else(|| BridgeError::InvalidArgs(format!("{what} needs 'y'")))?;
            Ok((number(x, what)?, number(y, what)?))
        }
        _ => Err(BridgeError::InvalidArgs(format!("{what} must be an object with x and y, or a two-element array"))),
    }
}

fn rgba(value: &Value, what: &str) -> Result<Rgba, BridgeError> {
    match value {
        Value::Array(items) if items.len() == 3 || items.len() == 4 => {
            let alpha = if items.len() == 4 { number(&items[3], what)? } else { 1.0 };
            Ok([number(&items[0], what)?, number(&items[1], what)?, number(&items[2], what)?, alpha])
        }
        Value::Object(map) => {
            let component = |key: &str, default: f32| -> Result<f32, BridgeError> {
                match map.get(key) {
                    None | Some(Value::Null) => Ok(default),
                    Some(found) => number(found, what),
                }
            };
            Ok([component("r", 0.0)?, component("g", 0.0)?, component("b", 0.0)?, component("a", 1.0)?])
        }
        _ => Err(BridgeError::InvalidArgs(format!("{what} must be an object with r, g, b, a, or an array"))),
    }
}

fn rect4(value: &Value, what: &str) -> Result<Rect4, BridgeError> {
    let Value::Object(map) = value else {
        return Err(BridgeError::InvalidArgs(format!("{what} must have x, y, w, h, or position and size")));
    };
    if let (Some(position), Some(size)) = (map.get("position"), map.get("size")) {
        let (x, y) = pt(position, "a rect position")?;
        let (w, h) = pt(size, "a rect size")?;
        return Ok((x, y, w, h));
    }
    let get = |key: &str| -> Result<f32, BridgeError> {
        map.get(key)
            .ok_or_else(|| BridgeError::InvalidArgs(format!("{what} needs '{key}'")))
            .and_then(|found| number(found, what))
    };
    Ok((get("x")?, get("y")?, get("w")?, get("h")?))
}

fn field<'a>(args: &'a Value, key: &str, op: &str) -> Result<&'a Value, BridgeError> {
    args.get(key)
        .filter(|value| !value.is_null())
        .ok_or_else(|| BridgeError::InvalidArgs(format!("'{key}' is required for op '{op}'")))
}

fn point_list(args: &Value, op: &str) -> Result<Vec<Pt>, BridgeError> {
    let Value::Array(items) = field(args, "points", op)? else {
        return Err(BridgeError::InvalidArgs(format!("'points' must be an array for op '{op}'")));
    };
    if items.is_empty() {
        return Err(BridgeError::InvalidArgs(format!("'points' is empty for op '{op}'")));
    }
    items.iter().map(|item| pt(item, "a point")).collect()
}

fn color_list(args: &Value, op: &str) -> Result<Vec<Rgba>, BridgeError> {
    let Value::Array(items) = field(args, "colors", op)? else {
        return Err(BridgeError::InvalidArgs(format!("'colors' must be an array for op '{op}'")));
    };
    items.iter().map(|item| rgba(item, "a colour")).collect()
}

fn opt_f32(args: &Value, key: &str, default: f32) -> Result<f32, BridgeError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(value) => number(value, &format!("'{key}'")),
    }
}

fn opt_i32(args: &Value, key: &str, default: i32) -> Result<i32, BridgeError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(value) => value
            .as_i64()
            .map(|n| n as i32)
            .ok_or_else(|| BridgeError::InvalidArgs(format!("'{key}' must be an integer"))),
    }
}

fn opt_bool(args: &Value, key: &str, default: bool) -> Result<bool, BridgeError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Bool(found)) => Ok(*found),
        Some(_) => Err(BridgeError::InvalidArgs(format!("'{key}' must be a boolean"))),
    }
}

fn opt_color(args: &Value, key: &str, default: Rgba) -> Result<Rgba, BridgeError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(value) => rgba(value, &format!("'{key}'")),
    }
}

/// Parse one op into a command. Engine-free, so `cargo test` reaches all of it.
pub fn parse_command(op: &str, args: &Value) -> Result<Command, BridgeError> {
    check_keys(args, op)?;
    let width = opt_f32(args, "width", -1.0)?;
    let antialiased = opt_bool(args, "antialiased", false)?;
    let filled = opt_bool(args, "filled", true)?;
    let color = opt_color(args, "color", WHITE)?;
    match op {
        "line" => Ok(Command::Line {
            from: pt(field(args, "from", op)?, "'from'")?,
            to: pt(field(args, "to", op)?, "'to'")?,
            color,
            width,
            antialiased,
        }),
        "dashed_line" => Ok(Command::DashedLine {
            from: pt(field(args, "from", op)?, "'from'")?,
            to: pt(field(args, "to", op)?, "'to'")?,
            color,
            width,
            dash: opt_f32(args, "dash", 2.0)?,
            aligned: opt_bool(args, "aligned", true)?,
            antialiased,
        }),
        "polyline" => Ok(Command::Polyline { points: point_list(args, op)?, color, width, antialiased }),
        "multiline" => Ok(Command::Multiline { points: point_list(args, op)?, color, width, antialiased }),
        "polyline_colors" | "multiline_colors" => {
            let points = point_list(args, op)?;
            let colors = color_list(args, op)?;
            if colors.len() != points.len() {
                return Err(BridgeError::InvalidArgs(format!(
                    "op '{op}' needs one colour per point: {} points, {} colours",
                    points.len(),
                    colors.len()
                )));
            }
            if op == "polyline_colors" {
                Ok(Command::PolylineColors { points, colors, width, antialiased })
            } else {
                Ok(Command::MultilineColors { points, colors, width, antialiased })
            }
        }
        "arc" => Ok(Command::Arc {
            center: pt(field(args, "center", op)?, "'center'")?,
            radius: number(field(args, "radius", op)?, "'radius'")?,
            start_angle: number(field(args, "start_angle", op)?, "'start_angle'")?,
            end_angle: number(field(args, "end_angle", op)?, "'end_angle'")?,
            point_count: opt_i32(args, "point_count", 32)?,
            color,
            width,
            antialiased,
        }),
        // draw_circle names this 'position', where gd_render debug_draw calls
        // the same thing 'center'. Following the engine rather than the sibling
        // tool, because gd_classdb reports the engine's name.
        "circle" => Ok(Command::Circle {
            position: pt(field(args, "position", op)?, "'position'")?,
            radius: number(field(args, "radius", op)?, "'radius'")?,
            color,
            filled,
            width,
            antialiased,
        }),
        "ellipse" => Ok(Command::Ellipse {
            position: pt(field(args, "position", op)?, "'position'")?,
            major: number(field(args, "major", op)?, "'major'")?,
            minor: number(field(args, "minor", op)?, "'minor'")?,
            color,
            filled,
            width,
            antialiased,
        }),
        "ellipse_arc" => Ok(Command::EllipseArc {
            center: pt(field(args, "center", op)?, "'center'")?,
            major: number(field(args, "major", op)?, "'major'")?,
            minor: number(field(args, "minor", op)?, "'minor'")?,
            start_angle: number(field(args, "start_angle", op)?, "'start_angle'")?,
            end_angle: number(field(args, "end_angle", op)?, "'end_angle'")?,
            point_count: opt_i32(args, "point_count", 32)?,
            color,
            width,
            antialiased,
        }),
        "rect" => Ok(Command::Rect {
            rect: rect4(field(args, "rect", op)?, "'rect'")?,
            color,
            filled,
            width,
            antialiased,
        }),
        "polygon" => {
            let points = point_list(args, op)?;
            let colors = color_list(args, op)?;
            if colors.len() != points.len() {
                return Err(BridgeError::InvalidArgs(format!(
                    "op 'polygon' needs one colour per point: {} points, {} colours; for one colour over the whole polygon use op 'colored_polygon'",
                    points.len(),
                    colors.len()
                )));
            }
            Ok(Command::Polygon { points, colors })
        }
        "colored_polygon" => Ok(Command::ColoredPolygon { points: point_list(args, op)?, color }),
        "string" => Ok(Command::Text {
            font: match args.get("font") {
                None | Some(Value::Null) => None,
                Some(Value::String(path)) => Some(path.clone()),
                Some(_) => return Err(BridgeError::InvalidArgs("'font' must be a res:// path".into())),
            },
            pos: pt(field(args, "position", op)?, "'position'")?,
            text: match field(args, "text", op)? {
                Value::String(text) => text.clone(),
                _ => return Err(BridgeError::InvalidArgs("'text' must be a string".into())),
            },
            font_size: opt_i32(args, "font_size", 16)?,
            color,
        }),
        "texture_rect" => Ok(Command::TextureRect {
            texture: match field(args, "texture", op)? {
                Value::String(path) => path.clone(),
                _ => return Err(BridgeError::InvalidArgs("'texture' must be a res:// path".into())),
            },
            rect: rect4(field(args, "rect", op)?, "'rect'")?,
            tile: opt_bool(args, "tile", false)?,
            modulate: opt_color(args, "modulate", WHITE)?,
            transpose: opt_bool(args, "transpose", false)?,
        }),
        "set_transform" => Ok(Command::SetTransform {
            position: match args.get("position") {
                None | Some(Value::Null) => (0.0, 0.0),
                Some(value) => pt(value, "'position'")?,
            },
            rotation: opt_f32(args, "rotation", 0.0)?,
            scale: match args.get("scale") {
                None | Some(Value::Null) => (1.0, 1.0),
                Some(value) => pt(value, "'scale'")?,
            },
        }),
        other => Err(BridgeError::InvalidArgs(format!(
            "unknown op '{other}'; expected {}, batch, list, or clear",
            DRAW_OPS.join(", ")
        ))),
    }
}

fn pt_json(point: Pt) -> Value {
    json!({ "x": point.0, "y": point.1 })
}

fn color_json(color: Rgba) -> Value {
    json!({ "r": color[0], "g": color[1], "b": color[2], "a": color[3] })
}

fn rect_json(rect: Rect4) -> Value {
    json!({ "x": rect.0, "y": rect.1, "w": rect.2, "h": rect.3 })
}

fn points_json(points: &[Pt]) -> Value {
    Value::Array(points.iter().map(|point| pt_json(*point)).collect())
}

fn colors_json(colors: &[Rgba]) -> Value {
    Value::Array(colors.iter().map(|color| color_json(*color)).collect())
}

/// What `list` reports: the command as the overlay holds it, defaults filled
/// in, rather than as it arrived.
pub fn command_json(command: &Command) -> Value {
    let mut map = Map::new();
    match command {
        Command::Line { from, to, color, width, antialiased } => {
            map.insert("op".into(), json!("line"));
            map.insert("from".into(), pt_json(*from));
            map.insert("to".into(), pt_json(*to));
            map.insert("color".into(), color_json(*color));
            map.insert("width".into(), json!(width));
            map.insert("antialiased".into(), json!(antialiased));
        }
        Command::DashedLine { from, to, color, width, dash, aligned, antialiased } => {
            map.insert("op".into(), json!("dashed_line"));
            map.insert("from".into(), pt_json(*from));
            map.insert("to".into(), pt_json(*to));
            map.insert("color".into(), color_json(*color));
            map.insert("width".into(), json!(width));
            map.insert("dash".into(), json!(dash));
            map.insert("aligned".into(), json!(aligned));
            map.insert("antialiased".into(), json!(antialiased));
        }
        Command::Polyline { points, color, width, antialiased } => {
            map.insert("op".into(), json!("polyline"));
            map.insert("points".into(), points_json(points));
            map.insert("color".into(), color_json(*color));
            map.insert("width".into(), json!(width));
            map.insert("antialiased".into(), json!(antialiased));
        }
        Command::Multiline { points, color, width, antialiased } => {
            map.insert("op".into(), json!("multiline"));
            map.insert("points".into(), points_json(points));
            map.insert("color".into(), color_json(*color));
            map.insert("width".into(), json!(width));
            map.insert("antialiased".into(), json!(antialiased));
        }
        Command::PolylineColors { points, colors, width, antialiased } => {
            map.insert("op".into(), json!("polyline_colors"));
            map.insert("points".into(), points_json(points));
            map.insert("colors".into(), colors_json(colors));
            map.insert("width".into(), json!(width));
            map.insert("antialiased".into(), json!(antialiased));
        }
        Command::MultilineColors { points, colors, width, antialiased } => {
            map.insert("op".into(), json!("multiline_colors"));
            map.insert("points".into(), points_json(points));
            map.insert("colors".into(), colors_json(colors));
            map.insert("width".into(), json!(width));
            map.insert("antialiased".into(), json!(antialiased));
        }
        Command::Arc { center, radius, start_angle, end_angle, point_count, color, width, antialiased } => {
            map.insert("op".into(), json!("arc"));
            map.insert("center".into(), pt_json(*center));
            map.insert("radius".into(), json!(radius));
            map.insert("start_angle".into(), json!(start_angle));
            map.insert("end_angle".into(), json!(end_angle));
            map.insert("point_count".into(), json!(point_count));
            map.insert("color".into(), color_json(*color));
            map.insert("width".into(), json!(width));
            map.insert("antialiased".into(), json!(antialiased));
        }
        Command::Circle { position, radius, color, filled, width, antialiased } => {
            map.insert("op".into(), json!("circle"));
            map.insert("position".into(), pt_json(*position));
            map.insert("radius".into(), json!(radius));
            map.insert("color".into(), color_json(*color));
            map.insert("filled".into(), json!(filled));
            map.insert("width".into(), json!(width));
            map.insert("antialiased".into(), json!(antialiased));
        }
        Command::Ellipse { position, major, minor, color, filled, width, antialiased } => {
            map.insert("op".into(), json!("ellipse"));
            map.insert("position".into(), pt_json(*position));
            map.insert("major".into(), json!(major));
            map.insert("minor".into(), json!(minor));
            map.insert("color".into(), color_json(*color));
            map.insert("filled".into(), json!(filled));
            map.insert("width".into(), json!(width));
            map.insert("antialiased".into(), json!(antialiased));
        }
        Command::EllipseArc {
            center,
            major,
            minor,
            start_angle,
            end_angle,
            point_count,
            color,
            width,
            antialiased,
        } => {
            map.insert("op".into(), json!("ellipse_arc"));
            map.insert("center".into(), pt_json(*center));
            map.insert("major".into(), json!(major));
            map.insert("minor".into(), json!(minor));
            map.insert("start_angle".into(), json!(start_angle));
            map.insert("end_angle".into(), json!(end_angle));
            map.insert("point_count".into(), json!(point_count));
            map.insert("color".into(), color_json(*color));
            map.insert("width".into(), json!(width));
            map.insert("antialiased".into(), json!(antialiased));
        }
        Command::Rect { rect, color, filled, width, antialiased } => {
            map.insert("op".into(), json!("rect"));
            map.insert("rect".into(), rect_json(*rect));
            map.insert("color".into(), color_json(*color));
            map.insert("filled".into(), json!(filled));
            map.insert("width".into(), json!(width));
            map.insert("antialiased".into(), json!(antialiased));
        }
        Command::Polygon { points, colors } => {
            map.insert("op".into(), json!("polygon"));
            map.insert("points".into(), points_json(points));
            map.insert("colors".into(), colors_json(colors));
        }
        Command::ColoredPolygon { points, color } => {
            map.insert("op".into(), json!("colored_polygon"));
            map.insert("points".into(), points_json(points));
            map.insert("color".into(), color_json(*color));
        }
        Command::Text { font, pos, text, font_size, color } => {
            map.insert("op".into(), json!("string"));
            map.insert("font".into(), font.clone().map(Value::String).unwrap_or(Value::Null));
            map.insert("position".into(), pt_json(*pos));
            map.insert("text".into(), json!(text));
            map.insert("font_size".into(), json!(font_size));
            map.insert("color".into(), color_json(*color));
        }
        Command::TextureRect { texture, rect, tile, modulate, transpose } => {
            map.insert("op".into(), json!("texture_rect"));
            map.insert("texture".into(), json!(texture));
            map.insert("rect".into(), rect_json(*rect));
            map.insert("tile".into(), json!(tile));
            map.insert("modulate".into(), color_json(*modulate));
            map.insert("transpose".into(), json!(transpose));
        }
        Command::SetTransform { position, rotation, scale } => {
            map.insert("op".into(), json!("set_transform"));
            map.insert("position".into(), pt_json(*position));
            map.insert("rotation".into(), json!(rotation));
            map.insert("scale".into(), pt_json(*scale));
        }
    }
    Value::Object(map)
}

fn to_color(color: Rgba) -> Color {
    Color::from_rgba(color[0], color[1], color[2], color[3])
}

fn to_vector(point: Pt) -> Vector2 {
    Vector2::new(point.0, point.1)
}

fn to_rect(rect: Rect4) -> Rect2 {
    Rect2::new(Vector2::new(rect.0, rect.1), Vector2::new(rect.2, rect.3))
}

fn packed_points(points: &[Pt]) -> PackedVector2Array {
    points.iter().map(|point| to_vector(*point)).collect()
}

fn packed_colors(colors: &[Rgba]) -> PackedColorArray {
    colors.iter().map(|color| to_color(*color)).collect()
}

/// A command with its resources already resolved.
///
/// Resolution happens once, when the call arrives, so a bad `res://` path is a
/// structured error the caller sees rather than a draw that quietly does
/// nothing on a later frame.
struct Stored {
    command: Command,
    font: Option<Gd<Font>>,
    texture: Option<Gd<Texture2D>>,
}

fn load_resource(path: &str, what: &str) -> Result<Gd<Resource>, BridgeError> {
    ResourceLoader::singleton()
        .load(path)
        .ok_or_else(|| BridgeError::InvalidArgs(format!("no {what} at '{path}'")))
}

fn resolve(command: Command) -> Result<Stored, BridgeError> {
    let mut font = None;
    let mut texture = None;
    match &command {
        Command::Text { font: path, .. } => {
            font = match path {
                Some(path) => Some(load_resource(path, "font")?.try_cast::<Font>().map_err(|resource| {
                    BridgeError::InvalidArgs(format!(
                        "'{path}' is {}, not a Font",
                        resource.get_class()
                    ))
                })?),
                // The engine's own example for draw_string uses exactly this
                // pair, so text with no font asked for is the project default
                // rather than an error.
                None => ThemeDb::singleton().get_fallback_font(),
            };
            if font.is_none() {
                return Err(BridgeError::Internal("ThemeDb has no fallback font".into()));
            }
        }
        Command::TextureRect { texture: path, .. } => {
            texture = Some(load_resource(path, "texture")?.try_cast::<Texture2D>().map_err(|resource| {
                BridgeError::InvalidArgs(format!("'{path}' is {}, not a Texture2D", resource.get_class()))
            })?);
        }
        _ => {}
    }
    Ok(Stored { command, font, texture })
}

/// The bridge-owned child that holds the list and replays it on every redraw.
#[derive(GodotClass)]
#[class(base = Node2D, init)]
struct ConduitCanvasDraw {
    base: Base<Node2D>,
    commands: Vec<Stored>,
}

#[godot_api]
impl INode2D for ConduitCanvasDraw {
    fn draw(&mut self) {
        // Taken out and put back, because emitting needs &mut self through the
        // base while the list is borrowed. The same shape as ConduitDebugDraw2D.
        let commands = std::mem::take(&mut self.commands);
        for stored in &commands {
            self.emit(stored);
        }
        self.commands = commands;
    }
}

impl ConduitCanvasDraw {
    fn emit(&mut self, stored: &Stored) {
        match &stored.command {
            Command::Line { from, to, color, width, antialiased } => {
                self.base_mut()
                    .draw_line_ex(to_vector(*from), to_vector(*to), to_color(*color))
                    .width(*width)
                    .antialiased(*antialiased)
                    .done();
            }
            Command::DashedLine { from, to, color, width, dash, aligned, antialiased } => {
                self.base_mut()
                    .draw_dashed_line_ex(to_vector(*from), to_vector(*to), to_color(*color))
                    .width(*width)
                    .dash(*dash)
                    .aligned(*aligned)
                    .antialiased(*antialiased)
                    .done();
            }
            Command::Polyline { points, color, width, antialiased } => {
                let packed = packed_points(points);
                self.base_mut()
                    .draw_polyline_ex(&packed, to_color(*color))
                    .width(*width)
                    .antialiased(*antialiased)
                    .done();
            }
            Command::PolylineColors { points, colors, width, antialiased } => {
                let packed = packed_points(points);
                let tints = packed_colors(colors);
                self.base_mut()
                    .draw_polyline_colors_ex(&packed, &tints)
                    .width(*width)
                    .antialiased(*antialiased)
                    .done();
            }
            Command::Multiline { points, color, width, antialiased } => {
                let packed = packed_points(points);
                self.base_mut()
                    .draw_multiline_ex(&packed, to_color(*color))
                    .width(*width)
                    .antialiased(*antialiased)
                    .done();
            }
            Command::MultilineColors { points, colors, width, antialiased } => {
                let packed = packed_points(points);
                let tints = packed_colors(colors);
                self.base_mut()
                    .draw_multiline_colors_ex(&packed, &tints)
                    .width(*width)
                    .antialiased(*antialiased)
                    .done();
            }
            Command::Arc { center, radius, start_angle, end_angle, point_count, color, width, antialiased } => {
                self.base_mut()
                    .draw_arc_ex(
                        to_vector(*center),
                        *radius,
                        *start_angle,
                        *end_angle,
                        *point_count,
                        to_color(*color),
                    )
                    .width(*width)
                    .antialiased(*antialiased)
                    .done();
            }
            Command::Circle { position, radius, color, filled, width, antialiased } => {
                self.base_mut()
                    .draw_circle_ex(to_vector(*position), *radius, to_color(*color))
                    .filled(*filled)
                    .width(*width)
                    .antialiased(*antialiased)
                    .done();
            }
            Command::Ellipse { position, major, minor, color, filled, width, antialiased } => {
                self.base_mut()
                    .draw_ellipse_ex(to_vector(*position), *major, *minor, to_color(*color))
                    .filled(*filled)
                    .width(*width)
                    .antialiased(*antialiased)
                    .done();
            }
            Command::EllipseArc {
                center,
                major,
                minor,
                start_angle,
                end_angle,
                point_count,
                color,
                width,
                antialiased,
            } => {
                self.base_mut()
                    .draw_ellipse_arc_ex(
                        to_vector(*center),
                        *major,
                        *minor,
                        *start_angle,
                        *end_angle,
                        *point_count,
                        to_color(*color),
                    )
                    .width(*width)
                    .antialiased(*antialiased)
                    .done();
            }
            Command::Rect { rect, color, filled, width, antialiased } => {
                self.base_mut()
                    .draw_rect_ex(to_rect(*rect), to_color(*color))
                    .filled(*filled)
                    .width(*width)
                    .antialiased(*antialiased)
                    .done();
            }
            Command::Polygon { points, colors } => {
                let packed = packed_points(points);
                let tints = packed_colors(colors);
                self.base_mut().draw_polygon(&packed, &tints);
            }
            Command::ColoredPolygon { points, color } => {
                let packed = packed_points(points);
                self.base_mut().draw_colored_polygon(&packed, to_color(*color));
            }
            Command::Text { pos, text, font_size, color, .. } => {
                let Some(font) = stored.font.clone() else {
                    return;
                };
                self.base_mut()
                    .draw_string_ex(&font, to_vector(*pos), text)
                    .font_size(*font_size)
                    .modulate(to_color(*color))
                    .done();
            }
            Command::TextureRect { rect, tile, modulate, transpose, .. } => {
                let Some(texture) = stored.texture.clone() else {
                    return;
                };
                self.base_mut()
                    .draw_texture_rect_ex(&texture, to_rect(*rect), *tile)
                    .modulate(to_color(*modulate))
                    .transpose(*transpose)
                    .done();
            }
            Command::SetTransform { position, rotation, scale } => {
                self.base_mut()
                    .draw_set_transform_ex(to_vector(*position))
                    .rotation(*rotation)
                    .scale(to_vector(*scale))
                    .done();
            }
        }
    }
}

/// The target's overlay, creating it if this is the first draw on that node.
fn overlay_for(node_path: &str, create: bool) -> Result<Option<Gd<ConduitCanvasDraw>>, BridgeError> {
    let node = resolve_node(node_path)?;
    let mut canvas = node.clone().try_cast::<CanvasItem>().map_err(|node| {
        BridgeError::InvalidArgs(format!(
            "node at {node_path} is {}; drawing needs a CanvasItem (a Node2D or a Control)",
            node.get_class()
        ))
    })?;
    if let Some(existing) = canvas.get_node_or_null(OVERLAY_NAME) {
        return existing
            .try_cast::<ConduitCanvasDraw>()
            .map(Some)
            .map_err(|_| BridgeError::Internal(format!("{OVERLAY_NAME} under {node_path} has an unexpected type")));
    }
    if !create {
        return Ok(None);
    }
    // A Node2D child serves a Control target as well as a Node2D one: its
    // transform is relative to the parent CanvasItem, which for a Control is
    // the top-left of its rect, exactly the origin the Control's own _draw()
    // would use, and the parent's clip_contents clips it the same way.
    let mut overlay = ConduitCanvasDraw::new_alloc();
    overlay.set_name(OVERLAY_NAME);
    canvas.add_child(&overlay);
    Ok(Some(overlay))
}

fn append(overlay: &mut Gd<ConduitCanvasDraw>, commands: Vec<Command>, replace: bool) -> Result<usize, BridgeError> {
    let resolved = commands.into_iter().map(resolve).collect::<Result<Vec<_>, _>>()?;
    let mut bound = overlay.bind_mut();
    let held = if replace { 0 } else { bound.commands.len() };
    if held + resolved.len() > MAX_DRAW_COMMANDS {
        return Err(BridgeError::InvalidArgs(format!(
            "{} commands would exceed the {MAX_DRAW_COMMANDS} an overlay may hold ({held} already held); clear first or draw fewer",
            held + resolved.len()
        )));
    }
    if replace {
        bound.commands.clear();
    }
    bound.commands.extend(resolved);
    let total = bound.commands.len();
    drop(bound);
    overlay.queue_redraw();
    Ok(total)
}

fn node_path_of(args: &Value) -> Result<String, BridgeError> {
    match args.get("node_path").or_else(|| args.get("target")) {
        Some(Value::String(path)) if !path.is_empty() => Ok(path.clone()),
        _ => Err(BridgeError::InvalidArgs("'node_path' is required".into())),
    }
}

pub fn draw(args: &Value, _ctx: &FrameContext) -> HandlerOutcome {
    HandlerOutcome::Done((|| {
        let op = require_str(args, "op")?;
        let node_path = node_path_of(args)?;
        match op.as_str() {
            "list" => {
                let held = overlay_for(&node_path, false)?;
                let commands = match &held {
                    Some(overlay) => {
                        overlay.bind().commands.iter().map(|stored| command_json(&stored.command)).collect()
                    }
                    None => Vec::new(),
                };
                Ok(json!({
                    "node_path": node_path,
                    "count": commands.len(),
                    "max": MAX_DRAW_COMMANDS,
                    "commands": commands,
                }))
            }
            "clear" => {
                let held = overlay_for(&node_path, false)?;
                let cleared = match held {
                    Some(mut overlay) => {
                        let count = overlay.bind().commands.len();
                        overlay.bind_mut().commands.clear();
                        // Detached before the free, not merely queued for it.
                        // queue_free lands at the end of the frame, and the
                        // dispatcher drains up to max_commands per frame, so a
                        // draw arriving in the same drain would still find this
                        // node by name, append to it, answer with a success and
                        // lose the drawing when the free ran. Removing it makes
                        // the next get_node_or_null miss whatever the timing.
                        if let Some(mut parent) = overlay.get_parent() {
                            parent.remove_child(&overlay);
                        }
                        overlay.queue_free();
                        count
                    }
                    None => 0,
                };
                Ok(json!({ "node_path": node_path, "cleared": cleared }))
            }
            "batch" => {
                let Some(Value::Array(entries)) = args.get("commands") else {
                    return Err(BridgeError::InvalidArgs(
                        "'commands' must be an array of {op, ...} entries for op 'batch'".into(),
                    ));
                };
                // Parsed in full before anything is appended, so a batch with a
                // bad entry draws nothing rather than a prefix.
                let mut parsed = Vec::with_capacity(entries.len());
                for (index, entry) in entries.iter().enumerate() {
                    let entry_op = match entry.get("op") {
                        Some(Value::String(name)) => name.clone(),
                        _ => {
                            return Err(BridgeError::InvalidArgs(format!(
                                "command {index} has no 'op'"
                            )))
                        }
                    };
                    parsed.push(parse_command(&entry_op, entry).map_err(|error| match error {
                        BridgeError::InvalidArgs(message) => {
                            BridgeError::InvalidArgs(format!("command {index}: {message}"))
                        }
                        other => other,
                    })?);
                }
                let replace = opt_bool(args, "replace", false)?;
                let mut overlay = overlay_for(&node_path, true)?
                    .ok_or_else(|| BridgeError::Internal("overlay was not created".into()))?;
                let count = append(&mut overlay, parsed, replace)?;
                Ok(json!({
                    "node_path": node_path,
                    "op": "batch",
                    "drawn": entries.len(),
                    "replaced": replace,
                    "count": count,
                    "overlay": OVERLAY_NAME,
                }))
            }
            other => {
                let command = parse_command(other, args)?;
                let mut overlay = overlay_for(&node_path, true)?
                    .ok_or_else(|| BridgeError::Internal("overlay was not created".into()))?;
                let count = append(&mut overlay, vec![command], false)?;
                Ok(json!({
                    "node_path": node_path,
                    "op": other,
                    "count": count,
                    "overlay": OVERLAY_NAME,
                }))
            }
        }
    })())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(op: &str, args: Value) -> Result<Command, BridgeError> {
        parse_command(op, &args)
    }

    fn message(result: Result<Command, BridgeError>) -> String {
        match result {
            Err(BridgeError::InvalidArgs(message)) => message,
            other => panic!("expected InvalidArgs, got {other:?}"),
        }
    }

    #[test]
    fn line_takes_both_point_forms_and_defaults_the_rest() {
        let object = parse("line", json!({ "from": { "x": 1, "y": 2 }, "to": { "x": 3, "y": 4 } }));
        let array = parse("line", json!({ "from": [1, 2], "to": [3, 4] }));
        assert_eq!(object.unwrap(), array.unwrap());
        let Command::Line { color, width, antialiased, .. } =
            parse("line", json!({ "from": [0, 0], "to": [1, 1] })).unwrap()
        else {
            panic!("expected a line");
        };
        assert_eq!(color, WHITE);
        assert_eq!(width, -1.0);
        assert!(!antialiased);
    }

    #[test]
    fn circle_and_rect_default_to_filled() {
        let Command::Circle { filled, position, .. } =
            parse("circle", json!({ "position": [5, 6], "radius": 2 })).unwrap()
        else {
            panic!("expected a circle");
        };
        assert!(filled);
        assert_eq!(position, (5.0, 6.0));
        let Command::Rect { filled, rect, .. } = parse("rect", json!({ "rect": { "x": 1, "y": 2, "w": 3, "h": 4 } })).unwrap()
        else {
            panic!("expected a rect");
        };
        assert!(filled);
        assert_eq!(rect, (1.0, 2.0, 3.0, 4.0));
    }

    #[test]
    fn rect_accepts_position_and_size_as_well_as_x_y_w_h() {
        let corner = parse("rect", json!({ "rect": { "x": 1, "y": 2, "w": 3, "h": 4 } })).unwrap();
        let sized = parse(
            "rect",
            json!({ "rect": { "position": { "x": 1, "y": 2 }, "size": { "x": 3, "y": 4 } } }),
        )
        .unwrap();
        assert_eq!(corner, sized);
    }

    // The load-bearing refusal. 4.7's draw_polygon has no antialiased and no
    // width; accepting either and dropping it would report a capability the
    // engine does not have.
    #[test]
    fn polygon_refuses_the_parameters_4_7_does_not_offer() {
        let points = json!([[0, 0], [1, 0], [1, 1]]);
        let colors = json!([[1, 0, 0], [1, 0, 0], [1, 0, 0]]);
        for key in ["antialiased", "width"] {
            let mut args = json!({ "points": points, "colors": colors });
            args[key] = json!(if key == "width" { json!(2.0) } else { json!(true) });
            let refused = message(parse("polygon", args));
            assert!(refused.contains(key), "{refused}");
            assert!(refused.contains("points, colors"), "{refused}");
        }
        // The same parameters are accepted where the engine does offer them.
        assert!(parse("rect", json!({ "rect": { "x": 0, "y": 0, "w": 1, "h": 1 }, "antialiased": true })).is_ok());
    }

    #[test]
    fn a_misspelled_key_is_refused_rather_than_ignored() {
        let refused = message(parse("circle", json!({ "position": [0, 0], "radius": 1, "centre": [4, 4] })));
        assert!(refused.contains("'centre' is not an argument of op 'circle'"), "{refused}");
    }

    #[test]
    fn per_point_colours_must_match_the_points() {
        for op in ["polyline_colors", "multiline_colors", "polygon"] {
            let refused = message(parse(
                op,
                json!({ "points": [[0, 0], [1, 1], [2, 2]], "colors": [[1, 0, 0], [0, 1, 0]] }),
            ));
            assert!(refused.contains("3 points, 2 colours"), "{op}: {refused}");
        }
    }

    #[test]
    fn polygon_names_colored_polygon_when_one_colour_was_meant() {
        let refused = message(parse("polygon", json!({ "points": [[0, 0], [1, 1], [2, 2]], "colors": [[1, 0, 0]] })));
        assert!(refused.contains("colored_polygon"), "{refused}");
    }

    #[test]
    fn empty_points_are_refused() {
        let refused = message(parse("polyline", json!({ "points": [] })));
        assert!(refused.contains("'points' is empty"), "{refused}");
    }

    #[test]
    fn string_defaults_the_font_to_the_project_fallback() {
        let Command::Text { font, font_size, text, .. } =
            parse("string", json!({ "position": [0, 0], "text": "hello" })).unwrap()
        else {
            panic!("expected text");
        };
        assert_eq!(font, None);
        assert_eq!(font_size, 16);
        assert_eq!(text, "hello");
    }

    #[test]
    fn set_transform_defaults_to_the_identity() {
        let Command::SetTransform { position, rotation, scale } = parse("set_transform", json!({})).unwrap() else {
            panic!("expected a transform");
        };
        assert_eq!(position, (0.0, 0.0));
        assert_eq!(rotation, 0.0);
        assert_eq!(scale, (1.0, 1.0));
    }

    #[test]
    fn an_unknown_op_names_the_ops_that_exist() {
        let refused = message(parse("squiggle", json!({})));
        assert!(refused.contains("colored_polygon"), "{refused}");
        assert!(refused.contains("batch, list, or clear"), "{refused}");
    }

    #[test]
    fn every_draw_op_parses_from_its_own_minimal_arguments() {
        let triangle = json!([[0, 0], [4, 0], [4, 4]]);
        let tints = json!([[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
        let cases: Vec<(&str, Value)> = vec![
            ("line", json!({ "from": [0, 0], "to": [1, 1] })),
            ("dashed_line", json!({ "from": [0, 0], "to": [1, 1] })),
            ("polyline", json!({ "points": triangle })),
            ("polyline_colors", json!({ "points": triangle, "colors": tints })),
            ("multiline", json!({ "points": triangle })),
            ("multiline_colors", json!({ "points": triangle, "colors": tints })),
            ("arc", json!({ "center": [0, 0], "radius": 4, "start_angle": 0, "end_angle": 3 })),
            ("circle", json!({ "position": [0, 0], "radius": 4 })),
            ("ellipse", json!({ "position": [0, 0], "major": 4, "minor": 2 })),
            ("ellipse_arc", json!({ "center": [0, 0], "major": 4, "minor": 2, "start_angle": 0, "end_angle": 3 })),
            ("rect", json!({ "rect": { "x": 0, "y": 0, "w": 4, "h": 4 } })),
            ("polygon", json!({ "points": triangle, "colors": tints })),
            ("colored_polygon", json!({ "points": triangle })),
            ("string", json!({ "position": [0, 0], "text": "x" })),
            ("texture_rect", json!({ "texture": "res://x.png", "rect": { "x": 0, "y": 0, "w": 1, "h": 1 } })),
            ("set_transform", json!({})),
        ];
        // Every op the tool advertises must be reachable, and every case here
        // must name one that exists: a drifted list is a tool that documents an
        // op nobody can call.
        let covered: Vec<&str> = cases.iter().map(|(op, _)| *op).collect();
        assert_eq!(covered, DRAW_OPS.to_vec());
        for (op, args) in cases {
            assert!(parse(op, args).is_ok(), "{op} did not parse");
        }
    }

    #[test]
    fn list_round_trips_a_command_through_json() {
        let command = parse("circle", json!({ "position": [3, 4], "radius": 5, "filled": false, "width": 2 })).unwrap();
        let reported = command_json(&command);
        assert_eq!(reported["op"], json!("circle"));
        assert_eq!(reported["filled"], json!(false));
        assert_eq!(reported["width"], json!(2.0));
        assert_eq!(reported["position"]["x"], json!(3.0));
    }
}
