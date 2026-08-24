//! `gd_scene_tilemap`: the edit-time twin of `gd_tilemap`.
//!
//! One handler family, two names, the way `objects::object_tool` already
//! serves `gd_object` and `gd_scene_object`. The broker routes one MCP tool to
//! one bridge, so a `target` grammar cannot reach across: painting a tilemap
//! that gets *saved in a scene* needs a tool registered on the editor bridge,
//! and the alternative was telling an agent to loop `gd_scene_node_call
//! set_cell`, which is the tool-shaped gap the coverage matrix graded T2.
//!
//! The difference from the game half is the undo action, and it is the reason
//! this exists rather than a convenience. `editor/properties.rs` refuses to
//! undo-wrap `gd_scene_node_call` because an arbitrary method call has no
//! inverse. A paint op does have one: it knows which cells it touched and what
//! was in them, so it can record a genuine do/undo pair. That includes cells
//! that were *empty* before the paint, which is the case a `set_pattern`-based
//! undo would silently leave painted -- `set_pattern` pastes and leaves cells
//! the pattern does not cover alone.
//!
//! Cells are read before the write and again after it, and the undo half is
//! built from the difference. That is what makes `terrain_connect` undoable at
//! all: the engine re-tiles neighbouring cells nobody named, so the do/undo
//! pair has to cover what actually changed rather than what was asked for.

use godot::classes::{EditorUndoRedoManager, GridMap, TileMapLayer};
use godot::prelude::*;
use serde_json::{json, Value};

use crate::dispatcher::{FrameContext, HandlerOutcome};
use crate::handlers::args::require_str;
use crate::handlers::editor::support::{resolve_editor_node, undo_redo};
use crate::handlers::tilemap::{
    self, cell_in_region, cell_json, is_paint_op, parse_ivec2, parse_region_2d, read_cell,
    unknown_op, Cell, CellPos, PaintAction, TileSpec,
};
use crate::protocol::BridgeError;
use crate::variant_json::variant_to_json;

pub fn scene_tilemap(args: &Value, _ctx: &FrameContext) -> HandlerOutcome {
    HandlerOutcome::Done((|| {
        let op = require_str(args, "op")?;
        let node_path = require_str(args, "node_path")?;
        let node = resolve_editor_node(&node_path)?;
        let class = node.get_class().to_string();
        match node.clone().try_cast::<TileMapLayer>() {
            Ok(layer) => layer_op(layer, &op, args),
            Err(_) => match node.try_cast::<GridMap>() {
                Ok(grid) => grid_op(grid, &op, args),
                Err(_) => Err(BridgeError::InvalidArgs(if class == "TileMap" {
                    format!(
                        "node at {node_path} is the deprecated TileMap; expected TileMapLayer or GridMap"
                    )
                } else {
                    format!("node at {node_path} is {class}; expected TileMapLayer or GridMap")
                })),
            },
        }
    })())
}

fn layer_op(mut layer: Gd<TileMapLayer>, op: &str, args: &Value) -> Result<Value, BridgeError> {
    // Reads first: identical to the game bridge, and nothing to record.
    match op {
        "get_cell" => return Ok(cell_json(&read_cell(&layer, require_coords(args)?))),
        "used_cells" => {
            let region = parse_region_2d(args)?;
            let cells: Vec<Value> = layer
                .get_used_cells()
                .iter_shared()
                .map(|coords| (coords.x, coords.y))
                .filter(|coords| region.is_none_or(|r| cell_in_region(*coords, r)))
                .map(|coords| cell_json(&read_cell(&layer, coords)))
                .collect();
            let limit = crate::handlers::args::optional_u64(args, "limit")
                .map(|l| l.clamp(1, 1024))
                .unwrap_or(256);
            let offset = crate::handlers::args::optional_u64(args, "offset").unwrap_or(0);
            return Ok(crate::handlers::classdb::paginate(cells, limit, offset));
        }
        "used_rect" => {
            return Ok(json!({ "rect": variant_to_json(&layer.get_used_rect().to_variant()) }));
        }
        "pattern_get" => return tilemap::pattern_get(&layer, args),
        _ => {}
    }

    // Everything else mutates, so it goes through the undo-wrapped path.
    // set_cell and erase_cell become cell writes like any paint op; clear is
    // the one exception, for the reason given at its arm.
    let action = match op {
        "set_cell" => {
            PaintAction::Write(vec![Cell { coords: require_coords(args)?, tile: tilemap::parse_tile(args)? }])
        }
        "erase_cell" => {
            PaintAction::Write(vec![Cell { coords: require_coords(args)?, tile: TileSpec::EMPTY }])
        }
        // clear takes the property path rather than the cell path, because it
        // has an inverse the paint ops do not: a layer's whole cell map is one
        // `tile_map_data` byte array, and restoring it puts back every cell
        // exactly. Queuing one property pair instead of one method pair per
        // cell is what keeps clearing a real level possible at all -- the
        // 4096-cell paint cap would otherwise refuse any layer bigger than
        // 64x64, while the game half's `clear` accepted it.
        "clear" => return clear_layer(&mut layer),
        _ if is_paint_op(op) => tilemap::plan(&layer, op, args)?,
        other => return Err(unknown_op(other)),
    };
    if let PaintAction::Write(cells) = &action
        && cells.len() > tilemap::MAX_PAINT_CELLS
    {
        return Err(tilemap::over_cap(cells.len(), tilemap::MAX_PAINT_CELLS, op));
    }
    run_undoable(&mut layer, op, &action)
}

/// Clear every cell, undoably, in one queued pair.
fn clear_layer(layer: &mut Gd<TileMapLayer>) -> Result<Value, BridgeError> {
    let before = layer.get_tile_map_data_as_array();
    let count = layer.get_used_cells().len();
    if count == 0 {
        return Ok(json!({ "op": "clear", "cleared": true, "changed_count": 0, "action_name": Value::Null, "undoable": false }));
    }
    layer.clear();
    let after = layer.get_tile_map_data_as_array();
    let name = tilemap::action_name("clear", layer);
    let target = layer.clone();
    let mut ur = undo_redo()?;
    ur.create_action(name.as_str());
    ur.add_do_property(&target, "tile_map_data", &after.to_variant());
    ur.add_undo_property(&target, "tile_map_data", &before.to_variant());
    ur.commit_action_ex().execute(false).done();
    Ok(json!({
        "op": "clear",
        "cleared": true,
        "changed_count": count,
        "action_name": name,
        "undoable": true,
    }))
}

/// Snapshot, apply, snapshot again, then record the difference as a do/undo
/// pair and commit the action *without* executing it, since the write already
/// happened. `commit_action(false)` is what keeps this from painting twice.
fn run_undoable(
    layer: &mut Gd<TileMapLayer>,
    op: &str,
    action: &PaintAction,
) -> Result<Value, BridgeError> {
    let cells = tilemap::affected(layer, action);
    // Checked here rather than only in `plan`, because a terrain op expands to
    // its named cells plus one ring: 4000 named cells become five times that
    // many snapshotted and twice again as many queued undo methods, so the cap
    // has to bound the list that is actually recorded.
    if cells.len() > tilemap::MAX_PAINT_CELLS {
        return Err(tilemap::over_cap(cells.len(), tilemap::MAX_PAINT_CELLS, op));
    }
    let before = tilemap::snapshot(layer, &cells);
    tilemap::apply(layer, action);
    let after = tilemap::snapshot(layer, &cells);
    let changed = tilemap::changed(&before, &after);

    // Nothing moved: no action, and saying so is more useful than an empty
    // entry on the history that `gd_undo` would later consume for nothing.
    if changed.is_empty() {
        return Ok(tilemap::paint_response(op, &changed, None));
    }

    let name = tilemap::action_name(op, layer);
    let mut ur = undo_redo()?;
    ur.create_action(name.as_str());
    for (was, now) in before.iter().zip(after.iter()) {
        if was.tile == now.tile {
            continue;
        }
        queue_cell(&mut ur, layer, now, true)?;
        queue_cell(&mut ur, layer, was, false)?;
    }
    ur.commit_action_ex().execute(false).done();
    Ok(tilemap::paint_response(op, &changed, Some(&name)))
}

/// Queue one cell write on the undo manager. An empty cell is `erase_cell`
/// rather than `set_cell(-1)` so an undo that restores emptiness reads as an
/// erase in the history, and so the two directions are symmetric.
fn queue_cell(
    ur: &mut Gd<EditorUndoRedoManager>,
    layer: &Gd<TileMapLayer>,
    cell: &Cell,
    is_do: bool,
) -> Result<(), BridgeError> {
    let coords = Vector2i::new(cell.coords.0, cell.coords.1);
    let (method, call_args) = if cell.tile.is_empty() {
        ("erase_cell", vec![coords.to_variant()])
    } else {
        (
            "set_cell",
            vec![
                coords.to_variant(),
                cell.tile.source_id.to_variant(),
                Vector2i::new(cell.tile.atlas.0, cell.tile.atlas.1).to_variant(),
                cell.tile.alternative.to_variant(),
            ],
        )
    };
    let result = if is_do {
        ur.try_add_do_method(layer, method, &call_args)
    } else {
        ur.try_add_undo_method(layer, method, &call_args)
    };
    result.map_err(|error| {
        BridgeError::Internal(format!(
            "queueing {} {method} on the undo history failed: {error}",
            if is_do { "do" } else { "undo" }
        ))
    })
}

/// GridMap at edit time. The cell ops only: the paint ops are TileMapLayer
/// geometry, and the game half refuses them here for the same reason.
fn grid_op(mut grid: Gd<GridMap>, op: &str, args: &Value) -> Result<Value, BridgeError> {
    if is_paint_op(op) || op == "pattern_get" {
        return Err(BridgeError::InvalidArgs(format!(
            "op '{op}' is a TileMapLayer paint op; a GridMap has cells but no tile geometry, atlas, pattern, or terrain. Use set_cell for each cell"
        )));
    }
    let coords = |args: &Value| -> Result<Vector3i, BridgeError> {
        let value = args
            .get("coords")
            .ok_or_else(|| BridgeError::InvalidArgs("'coords' is required".into()))?;
        let obj = value.as_object();
        let list = value.as_array();
        let read = |index: usize, key: &str| -> Option<i64> {
            match (&list, &obj) {
                (Some(items), _) if items.len() == 3 => items[index].as_i64(),
                (_, Some(map)) => map.get(key).and_then(Value::as_i64),
                _ => None,
            }
        };
        match (read(0, "x"), read(1, "y"), read(2, "z")) {
            (Some(x), Some(y), Some(z)) => Ok(Vector3i::new(x as i32, y as i32, z as i32)),
            _ => Err(BridgeError::InvalidArgs(
                "'coords' must be [x, y, z] or {x, y, z} integers".into(),
            )),
        }
    };
    match op {
        "get_cell" => Ok(grid_cell(&grid, coords(args)?)),
        "used_cells" => Ok(json!({
            "items": grid.get_used_cells().iter_shared().map(|c| grid_cell(&grid, c)).collect::<Vec<Value>>(),
        })),
        "set_cell" | "erase_cell" | "clear" => {
            let (cells, item, orientation) = match op {
                "clear" => (grid.get_used_cells().iter_shared().collect::<Vec<Vector3i>>(), -1, 0),
                "erase_cell" => (vec![coords(args)?], -1, 0),
                _ => (
                    vec![coords(args)?],
                    args.get("item").and_then(Value::as_i64).ok_or_else(|| {
                        BridgeError::InvalidArgs("'item' is required for GridMap set_cell".into())
                    })? as i32,
                    args.get("orientation").and_then(Value::as_i64).unwrap_or(0) as i32,
                ),
            };
            let name = format!("Conduit: {op} on {}", grid.get_name());
            let mut ur = undo_redo()?;
            ur.create_action(name.as_str());
            for cell in &cells {
                let previous = grid.get_cell_item(*cell);
                let previous_orientation = grid.get_cell_item_orientation(*cell);
                grid.set_cell_item_ex(*cell, item).orientation(orientation).done();
                let queue = |ur: &mut Gd<EditorUndoRedoManager>, is_do: bool| {
                    let (value, turn) =
                        if is_do { (item, orientation) } else { (previous, previous_orientation) };
                    let call_args =
                        vec![cell.to_variant(), value.to_variant(), turn.max(0).to_variant()];
                    if is_do {
                        ur.try_add_do_method(&grid, "set_cell_item", &call_args)
                    } else {
                        ur.try_add_undo_method(&grid, "set_cell_item", &call_args)
                    }
                };
                queue(&mut ur, true).map_err(|e| {
                    BridgeError::Internal(format!("queueing do set_cell_item failed: {e}"))
                })?;
                queue(&mut ur, false).map_err(|e| {
                    BridgeError::Internal(format!("queueing undo set_cell_item failed: {e}"))
                })?;
            }
            ur.commit_action_ex().execute(false).done();
            Ok(json!({
                "op": op,
                "changed_count": cells.len(),
                "action_name": name,
                "undoable": true,
            }))
        }
        "used_rect" => Ok(json!({ "rect": Value::Null })),
        other => Err(unknown_op(other)),
    }
}

fn grid_cell(grid: &Gd<GridMap>, coords: Vector3i) -> Value {
    let item = grid.get_cell_item(coords);
    json!({
        "coords": { "x": coords.x, "y": coords.y, "z": coords.z },
        "item": item,
        "orientation": grid.get_cell_item_orientation(coords),
        "empty": item == -1,
    })
}

fn require_coords(args: &Value) -> Result<CellPos, BridgeError> {
    let value = args
        .get("coords")
        .ok_or_else(|| BridgeError::InvalidArgs("'coords' is required".into()))?;
    parse_ivec2(value, "coords")
}
