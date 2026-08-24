//! The tilemap paint ops, shared by both bridges.
//!
//! `gd_tilemap` could always write one cell per call, which is what graded the
//! TileMap editor's paint tools "eval only" in the coverage matrix: Line,
//! Rectangle and Bucket Fill are not engine calls at all, so an agent had to
//! reimplement the geometry and then spend a round trip per cell.
//!
//! The geometry half of this module is deliberately engine-free and works in
//! `(x, y)` tuples rather than `Vector2i`, matching what the cell parsers in
//! `runtime::systems2d3d` already did, so `cargo test` can pin Bresenham, the
//! half-open rectangle, the flood boundary and the scatter sequence without an
//! engine. The other half needs a `TileMapLayer` and is shared so the two
//! bridges differ only in how they resolve the node and whether they wrap the
//! write in an undo action.
//!
//! Terrains and patterns are engine calls rather than reimplementations
//! (`set_pattern`, `get_pattern`, `set_cells_terrain_connect`,
//! `set_cells_terrain_path`), which is why the two headings that look hardest
//! are the cheapest ones here.

use godot::builtin::{Array, Vector2i};
use godot::classes::{TileMapLayer, TileMapPattern};
use godot::prelude::*;
use serde_json::{json, Value};

use crate::handlers::args::{optional_bool, optional_f64, optional_u64};
use crate::protocol::BridgeError;

/// How many cells one paint call may write.
///
/// A cap rather than a stream because every op here is a single undo action on
/// the editor bridge, and an action holding an unbounded number of queued
/// method calls is a stall the caller cannot see coming. Refusing over the cap
/// follows `handles::MAX_HANDLES`: say no with the number, rather than silently
/// painting a prefix and reporting success.
pub const MAX_PAINT_CELLS: usize = 4096;

/// A cell coordinate. Tuples, not `Vector2i`, so the geometry below is testable
/// without an engine.
pub type CellPos = (i32, i32);

/// `(x, y, w, h)`, half-open on the far edge, matching `cell_in_region`.
pub type Region2 = (i32, i32, i32, i32);

/// What to write into a cell. `source_id == -1` is the engine's own "no tile"
/// value, so erasing is a write like any other rather than a second code path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TileSpec {
    pub source_id: i32,
    pub atlas: CellPos,
    pub alternative: i32,
}

impl TileSpec {
    pub const EMPTY: TileSpec = TileSpec { source_id: -1, atlas: (-1, -1), alternative: 0 };

    pub fn is_empty(&self) -> bool {
        self.source_id < 0
    }
}

/// One cell's full contents, either read back from a layer or queued for a write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cell {
    pub coords: CellPos,
    pub tile: TileSpec,
}

pub fn cell_json(cell: &Cell) -> Value {
    json!({
        "coords": { "x": cell.coords.0, "y": cell.coords.1 },
        "source_id": cell.tile.source_id,
        "atlas_coords": { "x": cell.tile.atlas.0, "y": cell.tile.atlas.1 },
        "alternative_tile": cell.tile.alternative,
        "empty": cell.tile.is_empty(),
    })
}

/// Bresenham over cell coordinates, endpoints included.
///
/// The editor's Line tool walks cells, not pixels, so this is integer
/// Bresenham on the map grid rather than anything that consults tile size or
/// the layer's transform.
pub fn line_cells(from: CellPos, to: CellPos) -> Vec<CellPos> {
    let (mut x, mut y) = from;
    let (x1, y1) = to;
    let dx = (x1 - x).abs();
    let dy = -(y1 - y).abs();
    let sx = if x < x1 { 1 } else { -1 };
    let sy = if y < y1 { 1 } else { -1 };
    let mut error = dx + dy;
    let mut cells = Vec::new();
    loop {
        cells.push((x, y));
        if (x, y) == (x1, y1) {
            return cells;
        }
        let doubled = error * 2;
        if doubled >= dy {
            error += dy;
            x += sx;
        }
        if doubled <= dx {
            error += dx;
            y += sy;
        }
    }
}

/// The cells of a rectangle, filled or as a one-cell-thick outline.
///
/// Half-open on the far edge, the convention `cell_in_region` already pins for
/// `used_cells` filtering, so a region means the same thing whether it is
/// selecting cells to read or naming cells to write.
pub fn rect_cells(region: Region2, filled: bool) -> Vec<CellPos> {
    let (x, y, w, h) = region;
    if w <= 0 || h <= 0 {
        return Vec::new();
    }
    let mut cells = Vec::new();
    for cy in y..y + h {
        for cx in x..x + w {
            let edge = cx == x || cx == x + w - 1 || cy == y || cy == y + h - 1;
            if filled || edge {
                cells.push((cx, cy));
            }
        }
    }
    cells
}

/// splitmix64, so a scatter is reproducible from its seed.
///
/// The engine's `RandomNumberGenerator` would work and would also make the
/// result depend on engine version and on whatever else drew from the global
/// stream. A named seed and a fixed generator mean the same call twice gives
/// the same cells, which is what lets a test assert the output rather than only
/// its cardinality.
fn next_random(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

/// Keep each cell with the given probability, walking the input in order.
pub fn scatter_cells(cells: &[CellPos], probability: f64, seed: u64) -> Vec<CellPos> {
    let probability = probability.clamp(0.0, 1.0);
    let mut state = seed;
    let mut kept = Vec::new();
    for cell in cells {
        let draw = next_random(&mut state) as f64 / u64::MAX as f64;
        if draw < probability {
            kept.push(*cell);
        }
    }
    kept
}

pub fn cell_in_region(cell: CellPos, region: Region2) -> bool {
    let (x, y, w, h) = region;
    cell.0 >= x && cell.0 < x + w && cell.1 >= y && cell.1 < y + h
}

/// Four-neighbour flood from `origin` over cells `matches` accepts, confined to
/// `bounds`.
///
/// Bounded by construction rather than by a timeout: an unbounded flood over
/// the "same tile" region of a mostly-empty layer has no boundary at all, so
/// the caller either names a region or inherits the layer's used rect, and
/// either way the walk cannot leave it. Hitting `cap` is an error rather than a
/// truncated success, because a half-filled region reported as filled is the
/// kind of quiet wrong answer this codebase refuses elsewhere.
pub fn flood_cells<F>(
    origin: CellPos,
    bounds: Region2,
    matches: F,
    cap: usize,
) -> Result<Vec<CellPos>, BridgeError>
where
    F: Fn(CellPos) -> bool,
{
    if !cell_in_region(origin, bounds) {
        return Err(BridgeError::InvalidArgs(format!(
            "bucket_fill origin ({}, {}) is outside the fill bounds (x {}, y {}, w {}, h {}); pass 'region' to say where the fill may go",
            origin.0, origin.1, bounds.0, bounds.1, bounds.2, bounds.3
        )));
    }
    let mut seen = std::collections::HashSet::new();
    let mut queue = std::collections::VecDeque::new();
    let mut filled = Vec::new();
    seen.insert(origin);
    queue.push_back(origin);
    while let Some(cell) = queue.pop_front() {
        if !matches(cell) {
            continue;
        }
        filled.push(cell);
        if filled.len() > cap {
            return Err(over_cap(filled.len(), cap, "bucket_fill"));
        }
        let neighbours =
            [(cell.0 + 1, cell.1), (cell.0 - 1, cell.1), (cell.0, cell.1 + 1), (cell.0, cell.1 - 1)];
        for neighbour in neighbours {
            if cell_in_region(neighbour, bounds) && seen.insert(neighbour) {
                queue.push_back(neighbour);
            }
        }
    }
    Ok(filled)
}

pub fn over_cap(count: usize, cap: usize, op: &str) -> BridgeError {
    BridgeError::InvalidArgs(format!(
        "{op} would write {count} cells, over the {cap}-cell limit for one paint call; paint it in smaller pieces"
    ))
}

pub fn parse_ivec2(value: &Value, name: &str) -> Result<CellPos, BridgeError> {
    if let Some(items) = value.as_array() {
        if items.len() == 2
            && let (Some(x), Some(y)) = (items[0].as_i64(), items[1].as_i64())
        {
            return Ok((x as i32, y as i32));
        }
    } else if let Some(obj) = value.as_object()
        && let (Some(x), Some(y)) =
            (obj.get("x").and_then(Value::as_i64), obj.get("y").and_then(Value::as_i64))
    {
        return Ok((x as i32, y as i32));
    }
    Err(BridgeError::InvalidArgs(format!("'{name}' must be [x, y] or {{x, y}} integers")))
}

pub fn parse_region_2d(args: &Value) -> Result<Option<Region2>, BridgeError> {
    let Some(region) = args.get("region") else {
        return Ok(None);
    };
    let obj = region
        .as_object()
        .ok_or_else(|| BridgeError::InvalidArgs("'region' must be {x, y, w, h}".into()))?;
    let get = |key: &str| {
        obj.get(key)
            .and_then(Value::as_i64)
            .map(|n| n as i32)
            .ok_or_else(|| BridgeError::InvalidArgs(format!("'region.{key}' must be an integer")))
    };
    Ok(Some((get("x")?, get("y")?, get("w")?, get("h")?)))
}

fn require_region(args: &Value, op: &str) -> Result<Region2, BridgeError> {
    parse_region_2d(args)?.ok_or_else(|| {
        BridgeError::InvalidArgs(format!("'region' {{x, y, w, h}} is required for {op}"))
    })
}

fn require_cell(args: &Value, key: &str) -> Result<CellPos, BridgeError> {
    let value =
        args.get(key).ok_or_else(|| BridgeError::InvalidArgs(format!("'{key}' is required")))?;
    parse_ivec2(value, key)
}

/// The tile a paint op writes: the same three fields `set_cell` has always
/// taken, defaulted the same way.
pub fn parse_tile(args: &Value) -> Result<TileSpec, BridgeError> {
    let source_id = args.get("source_id").and_then(Value::as_i64).unwrap_or(0) as i32;
    let atlas = match args.get("atlas_coords") {
        Some(value) => parse_ivec2(value, "atlas_coords")?,
        None => (0, 0),
    };
    let alternative = args.get("alternative_tile").and_then(Value::as_i64).unwrap_or(0) as i32;
    Ok(TileSpec { source_id, atlas, alternative })
}

/// An explicit list of cells, each either a bare coordinate or a coordinate
/// carrying its own tile. A level layout wants the second form; every geometry
/// op produces the first.
fn parse_cell_list(args: &Value, key: &str, fallback: TileSpec) -> Result<Vec<Cell>, BridgeError> {
    let value =
        args.get(key).ok_or_else(|| BridgeError::InvalidArgs(format!("'{key}' is required")))?;
    let items = value
        .as_array()
        .ok_or_else(|| BridgeError::InvalidArgs(format!("'{key}' must be an array of cells")))?;
    let mut cells = Vec::with_capacity(items.len());
    for item in items {
        // An object carrying `coords` brings its own tile; anything else is a
        // bare coordinate that takes the call's tile.
        match item.get("coords") {
            Some(coords) => {
                cells.push(Cell { coords: parse_ivec2(coords, "coords")?, tile: parse_tile(item)? })
            }
            None => cells.push(Cell { coords: parse_ivec2(item, key)?, tile: fallback }),
        }
    }
    Ok(cells)
}

fn to_vector(cell: CellPos) -> Vector2i {
    Vector2i::new(cell.0, cell.1)
}

fn from_vector(v: Vector2i) -> CellPos {
    (v.x, v.y)
}

fn vector_array(cells: &[CellPos]) -> Array<Vector2i> {
    let mut array = Array::new();
    for cell in cells {
        array.push(to_vector(*cell));
    }
    array
}

/// A paint op, resolved against the layer before anything is written.
///
/// Resolving before writing is what makes the editor's undo half possible: the
/// cells a call will touch are known, so their prior contents can be read while
/// they are still the prior contents.
pub enum PaintAction {
    /// Every geometry op collapses to this. `source_id == -1` erases.
    Write(Vec<Cell>),
    Pattern {
        position: CellPos,
        pattern: Gd<TileMapPattern>,
    },
    Terrain {
        cells: Vec<CellPos>,
        terrain_set: i32,
        terrain: i32,
        ignore_empty: bool,
        path: bool,
    },
    FixInvalid,
}

pub const PAINT_OPS: [&str; 9] = [
    "paint",
    "line",
    "rect",
    "bucket_fill",
    "scatter",
    "pattern_set",
    "terrain_connect",
    "terrain_path",
    "fix_invalid_tiles",
];

/// The op list, quoted back on a miss. One string serving both node kinds and
/// both bridges, beside the op list it quotes: four handlers reject an unknown
/// op, and four messages that drifted apart would be worse than the one this
/// replaces.
pub fn unknown_op(op: &str) -> BridgeError {
    BridgeError::InvalidArgs(format!(
        "unknown op '{op}'; expected a cell op (get_cell, set_cell, erase_cell, used_cells, used_rect, clear), a TileMapLayer paint op ({}), or pattern_get to capture a selection as a pattern",
        PAINT_OPS.join(", ")
    ))
}

pub fn is_paint_op(op: &str) -> bool {
    PAINT_OPS.contains(&op)
}

fn read_tile(layer: &Gd<TileMapLayer>, coords: Vector2i) -> TileSpec {
    let atlas = layer.get_cell_atlas_coords(coords);
    TileSpec {
        source_id: layer.get_cell_source_id(coords),
        atlas: from_vector(atlas),
        alternative: layer.get_cell_alternative_tile(coords),
    }
}

pub fn read_cell(layer: &Gd<TileMapLayer>, coords: CellPos) -> Cell {
    Cell { coords, tile: read_tile(layer, to_vector(coords)) }
}

/// The bounds a bucket fill may walk: the caller's region, or the layer's used
/// rect grown by one so a fill can close the ring around a drawn shape.
fn fill_bounds(layer: &Gd<TileMapLayer>, args: &Value) -> Result<Region2, BridgeError> {
    if let Some(region) = parse_region_2d(args)? {
        return Ok(region);
    }
    let used = layer.get_used_rect();
    if used.size.x <= 0 || used.size.y <= 0 {
        return Err(BridgeError::InvalidArgs(
            "bucket_fill has no bounds: the layer has no cells, so there is no used rect to fill inside. Pass 'region' {x, y, w, h}".into(),
        ));
    }
    Ok((used.position.x - 1, used.position.y - 1, used.size.x + 2, used.size.y + 2))
}

pub fn plan(layer: &Gd<TileMapLayer>, op: &str, args: &Value) -> Result<PaintAction, BridgeError> {
    let tile = parse_tile(args)?;
    let cells: Vec<Cell> = match op {
        "paint" => parse_cell_list(args, "cells", tile)?,
        "line" => {
            let from = require_cell(args, "from")?;
            let to = require_cell(args, "to")?;
            line_cells(from, to).into_iter().map(|coords| Cell { coords, tile }).collect()
        }
        "rect" => {
            let region = require_region(args, "rect")?;
            let filled = optional_bool(args, "filled").unwrap_or(true);
            rect_cells(region, filled).into_iter().map(|coords| Cell { coords, tile }).collect()
        }
        "bucket_fill" => {
            let origin = require_cell(args, "coords")?;
            let bounds = fill_bounds(layer, args)?;
            let target = read_tile(layer, to_vector(origin));
            let matches = |cell: CellPos| read_tile(layer, to_vector(cell)) == target;
            flood_cells(origin, bounds, matches, MAX_PAINT_CELLS)?
                .into_iter()
                .map(|coords| Cell { coords, tile })
                .collect()
        }
        "scatter" => {
            // Either an explicit cell list or a region, so scattering over an
            // area does not require the caller to enumerate it first.
            let candidates: Vec<Cell> = match args.get("cells") {
                Some(_) => parse_cell_list(args, "cells", tile)?,
                None => rect_cells(require_region(args, "scatter")?, true)
                    .into_iter()
                    .map(|coords| Cell { coords, tile })
                    .collect(),
            };
            let probability = optional_f64(args, "probability").unwrap_or(0.5);
            let seed = optional_u64(args, "seed").unwrap_or(0);
            let positions: Vec<CellPos> = candidates.iter().map(|cell| cell.coords).collect();
            let kept: std::collections::HashSet<CellPos> =
                scatter_cells(&positions, probability, seed).into_iter().collect();
            candidates.into_iter().filter(|cell| kept.contains(&cell.coords)).collect()
        }
        "pattern_set" => {
            let position = require_cell(args, "coords")?;
            let handle = args.get("pattern").and_then(Value::as_str).ok_or_else(|| {
                BridgeError::InvalidArgs(
                    "'pattern' is required: an 'object:<n>' handle from pattern_get".into(),
                )
            })?;
            let id = crate::handles::parse_handle_id(
                handle.strip_prefix(crate::handles::HANDLE_PREFIX).unwrap_or(handle),
            )?;
            let pattern =
                crate::handles::resolve(id)?.try_cast::<TileMapPattern>().map_err(|other| {
                    BridgeError::InvalidArgs(format!(
                        "handle '{handle}' holds a {}, not a TileMapPattern",
                        other.get_class()
                    ))
                })?;
            return Ok(PaintAction::Pattern { position, pattern });
        }
        "terrain_connect" | "terrain_path" => {
            let cells = parse_cell_list(args, "cells", tile)?;
            if cells.len() > MAX_PAINT_CELLS {
                return Err(over_cap(cells.len(), MAX_PAINT_CELLS, op));
            }
            let terrain_set = args.get("terrain_set").and_then(Value::as_i64).unwrap_or(0) as i32;
            let terrain = args.get("terrain").and_then(Value::as_i64).ok_or_else(|| {
                BridgeError::InvalidArgs("'terrain' is required (-1 clears the terrain)".into())
            })? as i32;
            let ignore_empty = optional_bool(args, "ignore_empty_terrains").unwrap_or(true);
            return Ok(PaintAction::Terrain {
                cells: cells.into_iter().map(|cell| cell.coords).collect(),
                terrain_set,
                terrain,
                ignore_empty,
                path: op == "terrain_path",
            });
        }
        "fix_invalid_tiles" => return Ok(PaintAction::FixInvalid),
        other => return Err(BridgeError::InvalidArgs(format!("'{other}' is not a paint op"))),
    };
    if cells.len() > MAX_PAINT_CELLS {
        return Err(over_cap(cells.len(), MAX_PAINT_CELLS, op));
    }
    Ok(PaintAction::Write(cells))
}

/// Every cell whose contents this action may change.
///
/// For a write that is exactly the cells written. For a terrain op it is not:
/// `set_cells_terrain_connect` is documented to update neighbouring tiles to
/// create correct transitions, and it does -- connecting one cell was measured
/// re-tiling its side neighbours (`docs/api-gaps.md`). Terrain matching only
/// consults immediate neighbours, so one ring is provably enough, and
/// `get_surrounding_cells` is the engine's own answer for which cells those are
/// under the layer's tile shape.
pub fn affected(layer: &Gd<TileMapLayer>, action: &PaintAction) -> Vec<CellPos> {
    match action {
        PaintAction::Write(cells) => cells.iter().map(|cell| cell.coords).collect(),
        PaintAction::Pattern { position, pattern } => {
            let mut layer = layer.clone();
            pattern
                .get_used_cells()
                .iter_shared()
                .map(|in_pattern| {
                    from_vector(layer.map_pattern(to_vector(*position), in_pattern, pattern))
                })
                .collect()
        }
        PaintAction::Terrain { cells, .. } => {
            let mut all: Vec<CellPos> = Vec::new();
            let mut seen = std::collections::HashSet::new();
            for cell in cells {
                if seen.insert(*cell) {
                    all.push(*cell);
                }
                for neighbour in layer.get_surrounding_cells(to_vector(*cell)).iter_shared() {
                    let neighbour = from_vector(neighbour);
                    if seen.insert(neighbour) {
                        all.push(neighbour);
                    }
                }
            }
            all
        }
        // Fixing invalid tiles can clear any cell, so the whole map is at risk.
        PaintAction::FixInvalid => layer.get_used_cells().iter_shared().map(from_vector).collect(),
    }
}

pub fn snapshot(layer: &Gd<TileMapLayer>, cells: &[CellPos]) -> Vec<Cell> {
    cells.iter().map(|coords| read_cell(layer, *coords)).collect()
}

pub fn apply(layer: &mut Gd<TileMapLayer>, action: &PaintAction) {
    match action {
        PaintAction::Write(cells) => {
            for cell in cells {
                write_cell(layer, cell);
            }
        }
        PaintAction::Pattern { position, pattern } => {
            layer.set_pattern(to_vector(*position), pattern);
        }
        PaintAction::Terrain { cells, terrain_set, terrain, ignore_empty, path } => {
            let array = vector_array(cells);
            if *path {
                layer
                    .set_cells_terrain_path_ex(&array, *terrain_set, *terrain)
                    .ignore_empty_terrains(*ignore_empty)
                    .done();
            } else {
                layer
                    .set_cells_terrain_connect_ex(&array, *terrain_set, *terrain)
                    .ignore_empty_terrains(*ignore_empty)
                    .done();
            }
        }
        PaintAction::FixInvalid => layer.fix_invalid_tiles(),
    }
}

pub fn write_cell(layer: &mut Gd<TileMapLayer>, cell: &Cell) {
    if cell.tile.is_empty() {
        layer.erase_cell(to_vector(cell.coords));
    } else {
        layer
            .set_cell_ex(to_vector(cell.coords))
            .source_id(cell.tile.source_id)
            .atlas_coords(to_vector(cell.tile.atlas))
            .alternative_tile(cell.tile.alternative)
            .done();
    }
}

/// The cells that actually differ, which is what a response reports.
///
/// A terrain op names cells it does not change and changes cells nobody named,
/// so "what you asked for" and "what happened" are different lists. Reporting
/// the difference rather than the request is what lets a caller see autotiling
/// happen instead of taking it on faith.
pub fn changed(before: &[Cell], after: &[Cell]) -> Vec<Cell> {
    before
        .iter()
        .zip(after.iter())
        .filter(|(was, now)| was.tile != now.tile)
        .map(|(_, now)| *now)
        .collect()
}

/// The name an undo action gets in the editor's history.
pub fn action_name(op: &str, layer: &Gd<TileMapLayer>) -> String {
    format!("Conduit: {op} on {}", layer.get_name())
}

/// The response every paint op returns, on either bridge.
pub fn paint_response(op: &str, changed: &[Cell], undo: Option<&str>) -> Value {
    json!({
        "op": op,
        "changed_count": changed.len(),
        "changed": changed.iter().map(cell_json).collect::<Vec<Value>>(),
        "action_name": undo,
        "undoable": undo.is_some(),
    })
}

/// Run a paint op straight against the layer, with no undo action.
///
/// This is the game bridge's whole implementation. A running game has no
/// editor history to record into, so there is nothing to wrap and the response
/// says `undoable: false` -- the same distinction `gd_node_set_property` and
/// `gd_scene_node_set_property` already draw between the two processes.
pub fn run_direct(
    layer: &mut Gd<TileMapLayer>,
    op: &str,
    args: &Value,
) -> Result<Value, BridgeError> {
    if op == "pattern_get" {
        return pattern_get(layer, args);
    }
    let action = plan(layer, op, args)?;
    let cells = affected(layer, &action);
    let before = snapshot(layer, &cells);
    apply(layer, &action);
    let after = snapshot(layer, &cells);
    Ok(paint_response(op, &changed(&before, &after), None))
}

/// `pattern_get` is the one op that reads rather than writes, so it never
/// reaches `plan`: it mints a handle on a new `TileMapPattern`, which is what
/// lets a pattern outlive the call that made it and be pasted by a later one.
pub fn pattern_get(layer: &Gd<TileMapLayer>, args: &Value) -> Result<Value, BridgeError> {
    let cells: Vec<CellPos> = match args.get("cells") {
        Some(_) => parse_cell_list(args, "cells", TileSpec::EMPTY)?
            .into_iter()
            .map(|cell| cell.coords)
            .collect(),
        None => rect_cells(require_region(args, "pattern_get")?, true),
    };
    if cells.len() > MAX_PAINT_CELLS {
        return Err(over_cap(cells.len(), MAX_PAINT_CELLS, "pattern_get"));
    }
    let pattern = layer
        .get_pattern(&vector_array(&cells))
        .ok_or_else(|| BridgeError::Internal("get_pattern returned nothing for those cells".into()))?;
    let size = pattern.get_size();
    let used = pattern.get_used_cells().len();
    let id = crate::handles::mint(pattern.upcast())?;
    Ok(json!({
        "op": "pattern_get",
        "handle": crate::handles::format_handle(id),
        "handle_class": "TileMapPattern",
        "size": { "x": size.x, "y": size.y },
        "cell_count": used,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_includes_both_endpoints_and_is_reversible() {
        assert_eq!(line_cells((0, 0), (0, 0)), vec![(0, 0)]);
        assert_eq!(line_cells((0, 0), (3, 0)), vec![(0, 0), (1, 0), (2, 0), (3, 0)]);
        assert_eq!(line_cells((0, 0), (0, -3)), vec![(0, 0), (0, -1), (0, -2), (0, -3)]);
        assert_eq!(line_cells((0, 0), (3, 3)), vec![(0, 0), (1, 1), (2, 2), (3, 3)]);
        let forward = line_cells((-2, 1), (4, 5));
        let backward = line_cells((4, 5), (-2, 1));
        assert_eq!(forward.first(), Some(&(-2, 1)));
        assert_eq!(forward.last(), Some(&(4, 5)));
        assert_eq!(forward.len(), backward.len());
    }

    #[test]
    fn a_line_steps_one_cell_at_a_time() {
        // The property that matters for painting: no gaps, so a drawn wall is
        // actually a wall. Every consecutive pair is 8-connected.
        for pair in line_cells((0, 0), (7, 3)).windows(2) {
            let (a, b) = (pair[0], pair[1]);
            assert!((a.0 - b.0).abs() <= 1 && (a.1 - b.1).abs() <= 1, "{a:?} -> {b:?}");
        }
    }

    #[test]
    fn a_rect_is_half_open_and_can_be_hollow() {
        assert_eq!(rect_cells((0, 0, 2, 2), true), vec![(0, 0), (1, 0), (0, 1), (1, 1)]);
        assert_eq!(rect_cells((0, 0, 0, 5), true), Vec::<CellPos>::new());
        assert_eq!(rect_cells((0, 0, 3, 3), false).len(), 8);
        assert!(!rect_cells((0, 0, 3, 3), false).contains(&(1, 1)));
        // A one-cell-wide rect is all edge, so hollow and filled agree.
        assert_eq!(rect_cells((2, 2, 1, 4), false), rect_cells((2, 2, 1, 4), true));
    }

    #[test]
    fn a_flood_stops_at_the_bounds_and_at_unmatched_cells() {
        // A ring of walls at x=0, x=4, y=0, y=4; fill the inside.
        let wall = |c: CellPos| c.0 == 0 || c.0 == 4 || c.1 == 0 || c.1 == 4;
        let filled = flood_cells((2, 2), (0, 0, 5, 5), |c| !wall(c), 1024).unwrap();
        assert_eq!(filled.len(), 9);
        assert!(filled.contains(&(1, 1)) && filled.contains(&(3, 3)));
        assert!(!filled.iter().any(|c| wall(*c)));
    }

    #[test]
    fn a_flood_outside_its_bounds_is_refused_rather_than_walked() {
        let err = flood_cells((9, 9), (0, 0, 4, 4), |_| true, 1024).unwrap_err();
        assert_eq!(err.code(), "invalid_args");
        assert!(err.to_string().contains("region"), "{err}");
    }

    #[test]
    fn a_flood_over_the_cap_is_an_error_not_a_prefix() {
        let err = flood_cells((0, 0), (0, 0, 100, 100), |_| true, 16).unwrap_err();
        assert_eq!(err.code(), "invalid_args");
        assert!(err.to_string().contains("16-cell"), "{err}");
    }

    #[test]
    fn scatter_is_reproducible_from_its_seed_and_varies_with_it() {
        let cells = rect_cells((0, 0, 16, 16), true);
        let a = scatter_cells(&cells, 0.5, 7);
        assert_eq!(a, scatter_cells(&cells, 0.5, 7));
        assert_ne!(a, scatter_cells(&cells, 0.5, 8));
        // The extremes are exact rather than probabilistic.
        assert_eq!(scatter_cells(&cells, 0.0, 7), Vec::<CellPos>::new());
        assert_eq!(scatter_cells(&cells, 1.0, 7), cells);
    }

    #[test]
    fn scatter_keeps_the_input_order() {
        // A scattered line is still a line, which is what makes scatter usable
        // over a path and not only over a rectangle.
        let cells = rect_cells((0, 0, 16, 16), true);
        let kept = scatter_cells(&cells, 0.5, 7);
        let indices: Vec<usize> =
            kept.iter().map(|c| cells.iter().position(|k| k == c).expect("kept cell")).collect();
        assert!(indices.windows(2).all(|pair| pair[0] < pair[1]));
    }

    #[test]
    fn scatter_lands_near_its_probability() {
        let cells = rect_cells((0, 0, 40, 40), true);
        let kept = scatter_cells(&cells, 0.25, 12345).len();
        assert!((350..=450).contains(&kept), "kept {kept} of 1600 at p=0.25");
    }

    #[test]
    fn an_empty_tile_spec_reads_as_empty() {
        assert!(TileSpec::EMPTY.is_empty());
        assert!(!TileSpec { source_id: 0, atlas: (0, 0), alternative: 0 }.is_empty());
    }

    #[test]
    fn changed_reports_only_cells_whose_contents_moved() {
        let tile = TileSpec { source_id: 0, atlas: (1, 1), alternative: 0 };
        let before =
            vec![Cell { coords: (0, 0), tile: TileSpec::EMPTY }, Cell { coords: (1, 0), tile }];
        let after = vec![Cell { coords: (0, 0), tile }, Cell { coords: (1, 0), tile }];
        let moved = changed(&before, &after);
        assert_eq!(moved.len(), 1);
        assert_eq!(moved[0].coords, (0, 0));
    }

    #[test]
    fn the_paint_op_list_and_the_predicate_agree() {
        for op in PAINT_OPS {
            assert!(is_paint_op(op), "{op}");
        }
        // pattern_get reads and mints a handle, so it is not on the write path.
        for op in ["get_cell", "set_cell", "used_cells", "pattern_get"] {
            assert!(!is_paint_op(op), "{op} is not a write op");
        }
    }

    #[test]
    fn the_unknown_op_message_names_every_paint_op() {
        // Built from PAINT_OPS rather than written out, so an op added without
        // a mention in the error cannot happen.
        let message = unknown_op("bucket").to_string();
        for op in PAINT_OPS {
            assert!(message.contains(op), "{op} missing from: {message}");
        }
        // pattern_get is a read rather than a write, so it is not in PAINT_OPS
        // and has to be named on its own; so do the cell ops.
        for op in ["pattern_get", "get_cell", "used_rect", "clear"] {
            assert!(message.contains(op), "{op} missing from: {message}");
        }
    }

    #[test]
    fn a_cell_list_takes_bare_coordinates_or_per_cell_tiles() {
        let fallback = TileSpec { source_id: 3, atlas: (0, 0), alternative: 0 };
        let args = json!({
            "cells": [
                [1, 2],
                { "x": 3, "y": 4 },
                { "coords": [5, 6], "source_id": 9, "atlas_coords": [2, 2] }
            ]
        });
        let cells = parse_cell_list(&args, "cells", fallback).unwrap();
        assert_eq!(cells[0], Cell { coords: (1, 2), tile: fallback });
        assert_eq!(cells[1], Cell { coords: (3, 4), tile: fallback });
        assert_eq!(cells[2].coords, (5, 6));
        assert_eq!(cells[2].tile.source_id, 9);
        assert_eq!(cells[2].tile.atlas, (2, 2));
    }

    #[test]
    fn the_ivec_parser_takes_both_forms_and_rejects_the_rest() {
        assert_eq!(parse_ivec2(&json!([2, 3]), "coords").unwrap(), (2, 3));
        assert_eq!(parse_ivec2(&json!({ "x": -1, "y": 5 }), "coords").unwrap(), (-1, 5));
        assert!(parse_ivec2(&json!([2.5, 3]), "coords").is_err());
        assert!(parse_ivec2(&json!([1]), "coords").is_err());
    }

    #[test]
    fn region_filters_are_half_open() {
        let region = (0, 0, 4, 2);
        assert!(cell_in_region((0, 0), region));
        assert!(cell_in_region((3, 1), region));
        assert!(!cell_in_region((4, 0), region));
        assert!(!cell_in_region((0, 2), region));
        assert!(!cell_in_region((-1, 0), region));
    }
}
