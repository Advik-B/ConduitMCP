// Which engine classes and members each dedicated Conduit tool actually fronts.
//
// This table is the only hand-written input to the audit, and it is what makes a
// T0 claim auditable: every member listed here was read off the handler that
// calls it (bridge/src/handlers/**), not inferred from a tool's name. Adding a
// tool without extending this table is allowed - the tool simply contributes no
// T0 coverage until someone says which engine API it fronts - but a rule naming
// a tool that no longer exists fails the harness test.

export interface CoverageRule {
  /** Tool name as registered by the broker. */
  tool: string;
  /** Ops of that tool the rule covers, for the report's justification column. */
  ops?: string[];
  /** Engine classes the rule applies to. Subclasses inherit the coverage. */
  classes: string[];
  /** Member names covered. */
  members: string[];
  /** Which bridge the coverage exists on. */
  side: "runtime" | "editor" | "both";
  note?: string;
}

/**
 * One tilemap claim as the two rules it really is: the game bridge serves it as
 * `gd_tilemap` and the editor bridge as `gd_scene_tilemap`, from one shared
 * handler (bridge/src/handlers/tilemap.rs).
 */
function tilemapPair(ops: string[], classes: string[], members: string[]): CoverageRule[] {
  return [
    { tool: "gd_tilemap", ops, classes, members, side: "runtime" },
    { tool: "gd_scene_tilemap", ops, classes, members, side: "editor" },
  ];
}

export const T0_COVERAGE: CoverageRule[] = [
  // The tilemap surface is one op set behind two names (phase 23), so each
  // class is claimed twice: `via` is a single tool name, and a member's runtime
  // via is gd_tilemap while its edit-time via is gd_scene_tilemap. Writing one
  // `side: "both"` rule would have to name one of them and be wrong about the
  // other half, which is the gd_node_call / gd_scene_node_call situation.
  ...tilemapPair(
    ["get_cell", "set_cell", "erase_cell", "used_cells", "used_rect", "clear"],
    ["TileMapLayer"],
    [
      "set_cell",
      "erase_cell",
      "clear",
      "get_cell_source_id",
      "get_cell_atlas_coords",
      "get_cell_alternative_tile",
      "get_used_cells",
      "get_used_rect",
    ],
  ),
  // The paint ops. Only half of them appear here: line, rect, bucket_fill and
  // scatter are geometry the bridge computes over set_cell and front no engine
  // member at all, so they claim none. get_surrounding_cells is listed because
  // the editor half calls it to find the cells a terrain edit may re-tile, not
  // because an op exposes it.
  ...tilemapPair(
    ["pattern_get", "pattern_set", "terrain_connect", "terrain_path", "fix_invalid_tiles"],
    ["TileMapLayer"],
    [
      "get_pattern",
      "set_pattern",
      "map_pattern",
      "set_cells_terrain_connect",
      "set_cells_terrain_path",
      "fix_invalid_tiles",
      "get_surrounding_cells",
    ],
  ),
  ...tilemapPair(
    ["get_cell", "set_cell", "erase_cell", "used_cells", "clear"],
    ["GridMap"],
    ["set_cell_item", "get_cell_item", "get_cell_item_orientation", "get_used_cells", "clear"],
  ),
  {
    tool: "gd_animation",
    ops: ["play", "pause", "stop", "seek", "queue", "set_speed", "state", "list"],
    classes: ["AnimationPlayer"],
    members: [
      "play",
      "pause",
      "stop",
      "seek",
      "queue",
      "speed_scale",
      "is_playing",
      "current_animation",
      "current_animation_length",
      "current_animation_position",
      "get_animation_list",
      "has_animation",
      "get_animation_library",
      "add_animation_library",
    ],
    side: "runtime",
  },
  {
    tool: "gd_animation",
    ops: ["create"],
    classes: ["Animation"],
    members: ["add_track", "track_insert_key", "track_set_path", "length", "loop_mode"],
    side: "runtime",
  },
  {
    tool: "gd_animation",
    ops: ["bone_get", "bone_set"],
    classes: ["Skeleton3D"],
    members: [
      "get_bone_count",
      "get_bone_name",
      "find_bone",
      "get_bone_pose_position",
      "get_bone_pose_rotation",
      "get_bone_pose_scale",
      "set_bone_pose_position",
      "set_bone_pose_rotation",
      "set_bone_pose_scale",
    ],
    side: "runtime",
  },
  {
    tool: "gd_animation",
    ops: ["tween"],
    classes: ["Tween"],
    members: ["tween_property", "set_trans", "set_ease"],
    side: "runtime",
    note: "Created through Node.create_tween; the Tween object itself is never addressable.",
  },
  {
    tool: "gd_animation",
    ops: ["tree"],
    classes: ["AnimationTree"],
    members: [],
    side: "runtime",
    note: "State machines are driven through parameters/playback rather than named methods (docs/api-gaps.md), so no member is claimed.",
  },
  {
    tool: "gd_physics",
    ops: ["raycast", "intersect_point", "intersect_shape"],
    classes: ["PhysicsDirectSpaceState2D", "PhysicsDirectSpaceState3D"],
    members: ["intersect_ray", "intersect_point", "intersect_shape"],
    side: "runtime",
  },
  {
    tool: "gd_physics",
    ops: ["world_get", "world_set"],
    classes: ["PhysicsServer2D", "PhysicsServer3D"],
    members: ["area_get_param", "area_set_param"],
    side: "runtime",
    note: "Default gravity answers on the space RID (docs/api-gaps.md); no other server method is reachable.",
  },
  {
    tool: "gd_physics",
    ops: ["nav_path"],
    classes: ["NavigationServer2D", "NavigationServer3D"],
    members: ["map_get_path"],
    side: "runtime",
  },
  {
    tool: "gd_physics",
    ops: ["nav_bake"],
    classes: ["NavigationRegion3D"],
    members: ["bake_navigation_mesh"],
    side: "runtime",
  },
  {
    tool: "gd_physics",
    ops: ["nav_bake"],
    classes: ["NavigationRegion2D"],
    members: ["bake_navigation_polygon"],
    side: "runtime",
  },
  {
    tool: "gd_physics",
    ops: ["world_get", "world_set"],
    classes: ["Engine"],
    members: ["physics_ticks_per_second"],
    side: "runtime",
  },
  {
    tool: "gd_render",
    ops: ["camera_get", "camera_set"],
    classes: ["Camera2D", "Camera3D"],
    members: ["make_current"],
    side: "runtime",
    note: "Camera state beyond make_current is read and written as properties, which is T1 territory.",
  },
  {
    tool: "gd_render",
    ops: ["debug_draw", "debug_clear"],
    classes: ["CanvasItem"],
    members: ["draw_line", "draw_circle", "draw_rect", "queue_redraw"],
    side: "runtime",
  },
  {
    tool: "gd_render",
    ops: ["debug_draw", "debug_clear"],
    classes: ["ImmediateMesh"],
    members: ["surface_begin", "surface_add_vertex", "surface_set_color", "surface_end", "clear_surfaces"],
    side: "runtime",
  },
  {
    tool: "gd_audio",
    ops: ["bus_list", "bus_set", "bus_add", "bus_remove", "bus_effect"],
    classes: ["AudioServer"],
    members: [
      "add_bus",
      "remove_bus",
      "bus_count",
      "get_bus_name",
      "set_bus_name",
      "get_bus_index",
      "get_bus_volume_db",
      "set_bus_volume_db",
      "is_bus_mute",
      "set_bus_mute",
      "is_bus_solo",
      "set_bus_solo",
      "set_bus_bypass_effects",
      "is_bus_bypassing_effects",
      "get_bus_send",
      "set_bus_send",
      "add_bus_effect",
      "remove_bus_effect",
      "get_bus_effect",
      "get_bus_effect_count",
      "set_bus_effect_enabled",
      "is_bus_effect_enabled",
    ],
    side: "runtime",
  },
  {
    tool: "gd_audio",
    ops: ["player"],
    classes: ["AudioStreamPlayer", "AudioStreamPlayer2D", "AudioStreamPlayer3D"],
    members: ["play", "stop", "get_playback_position"],
    side: "runtime",
  },
  {
    tool: "gd_window",
    ops: ["get_info", "set"],
    classes: ["Window"],
    members: ["size", "position", "title", "mode"],
    side: "runtime",
    note: "Setters are accepted as no-ops under a headless DisplayServer (docs/api-gaps.md).",
  },
  {
    tool: "gd_window",
    ops: ["get_info"],
    classes: ["DisplayServer"],
    members: ["get_screen_count", "screen_get_scale"],
    side: "runtime",
  },
  {
    tool: "gd_window",
    ops: ["os_info"],
    classes: ["OS"],
    members: ["get_name", "get_model_name", "get_version", "get_processor_count", "get_processor_name", "is_debug_build"],
    side: "runtime",
  },
  {
    tool: "gd_window",
    ops: ["locale_get", "locale_set"],
    classes: ["TranslationServer"],
    members: ["get_locale", "set_locale"],
    side: "runtime",
  },
  {
    tool: "gd_tree_mutate",
    ops: ["instantiate", "add_node", "free", "reparent", "change_scene"],
    classes: ["Node"],
    members: ["add_child", "queue_free", "reparent", "name"],
    side: "runtime",
  },
  {
    tool: "gd_tree_mutate",
    ops: ["instantiate", "change_scene"],
    classes: ["PackedScene"],
    members: ["instantiate", "can_instantiate"],
    side: "runtime",
  },
  {
    tool: "gd_tree_mutate",
    ops: ["change_scene"],
    classes: ["SceneTree"],
    members: ["change_scene_to_file"],
    side: "runtime",
  },
  {
    tool: "gd_input",
    ops: ["key", "action", "mouse_button", "mouse_motion", "joy_button", "joy_motion", "touch", "touch_drag", "magnify", "pan"],
    classes: ["Input"],
    members: ["action_press", "action_release", "parse_input_event"],
    side: "runtime",
    note: "Simulated joypad events drive actions, not Input.get_joy_axis (docs/api-gaps.md).",
  },
  { tool: "gd_screenshot", classes: ["Viewport"], members: ["get_texture"], side: "runtime" },
  { tool: "gd_screenshot", classes: ["Image"], members: ["save_png_to_buffer", "save_jpg_to_buffer", "resize"], side: "both" },
  { tool: "gd_perf", classes: ["Performance"], members: ["get_monitor"], side: "runtime" },
  {
    tool: "gd_signal",
    ops: ["connect", "disconnect", "emit", "list", "await"],
    classes: ["Object"],
    members: [
      "connect",
      "disconnect",
      "emit_signal",
      "get_signal_list",
      "get_signal_connection_list",
      "has_signal",
      "is_connected",
    ],
    side: "runtime",
    note: "Every op takes the target grammar, so the emitter may be a node, a singleton, or an object handle; await connects a native callable rather than delegating to gd_game_eval.",
  },
  {
    tool: "gd_node_get_info",
    classes: ["Object"],
    members: ["get_property_list", "get_method_list", "get_class"],
    side: "both",
  },
  {
    tool: "gd_classdb",
    ops: ["list_classes", "class_info", "properties", "methods", "signals", "constants", "enums", "parents", "exists"],
    classes: ["ClassDB"],
    members: [
      "class_exists",
      "get_class_list",
      "class_get_property_list",
      "class_get_method_list",
      "class_get_signal_list",
      "class_get_integer_constant_list",
      "class_get_enum_list",
      "get_parent_class",
      "is_parent_class",
      "class_get_integer_constant",
      "class_get_enum_constants",
    ],
    side: "both",
  },
  { tool: "gd_http_request", classes: ["HTTPRequest"], members: ["request"], side: "runtime" },
  {
    tool: "gd_websocket",
    ops: ["connect", "send", "recv", "close", "status"],
    classes: ["WebSocketPeer"],
    members: [
      "connect_to_url",
      "send_text",
      "get_packet",
      "get_available_packet_count",
      "close",
      "get_ready_state",
      "get_close_code",
      "get_close_reason",
      "poll",
      "was_string_packet",
    ],
    side: "runtime",
  },
  {
    tool: "gd_multiplayer",
    ops: ["create_server", "create_client", "disconnect", "status"],
    classes: ["ENetMultiplayerPeer"],
    members: ["create_server", "create_client", "close", "get_connection_status", "get_unique_id"],
    side: "runtime",
  },
  {
    tool: "gd_multiplayer",
    ops: ["rpc", "rpc_config", "status"],
    classes: ["Node"],
    members: ["rpc", "rpc_id", "rpc_config", "multiplayer"],
    side: "runtime",
  },
  { tool: "gd_pause", classes: ["SceneTree"], members: ["paused"], side: "runtime" },
  { tool: "gd_set_time_scale", classes: ["Engine"], members: ["time_scale"], side: "runtime" },

  // Edit-time.
  {
    tool: "gd_scene_open",
    classes: ["EditorInterface"],
    members: ["open_scene_from_path", "get_edited_scene_root", "get_open_scenes", "reload_scene_from_path"],
    side: "editor",
  },
  {
    tool: "gd_scene_save",
    classes: ["EditorInterface"],
    members: ["save_scene", "save_scene_as", "save_all_scenes"],
    side: "editor",
  },
  { tool: "gd_scene_create", classes: ["PackedScene"], members: ["pack"], side: "editor" },
  { tool: "gd_scene_instantiate", classes: ["PackedScene"], members: ["instantiate"], side: "editor" },
  {
    tool: "gd_undo",
    classes: ["EditorUndoRedoManager"],
    members: ["create_action", "commit_action", "add_do_method", "add_undo_method", "add_do_property", "add_undo_property"],
    side: "editor",
    note: "Every edit-time mutation routes through this; gd_undo and gd_redo drive the resulting history.",
  },
  { tool: "gd_node_add", classes: ["Node"], members: ["add_child", "owner", "name"], side: "editor" },
  { tool: "gd_node_remove", classes: ["Node"], members: ["remove_child", "queue_free"], side: "editor" },
  { tool: "gd_node_reparent", classes: ["Node"], members: ["reparent"], side: "editor" },
  { tool: "gd_node_duplicate", classes: ["Node"], members: ["duplicate"], side: "editor" },
  {
    tool: "gd_node_group",
    ops: ["add", "remove", "list"],
    classes: ["Node"],
    members: ["add_to_group", "remove_from_group", "get_groups", "is_in_group"],
    side: "editor",
  },
  {
    tool: "gd_scene_signal",
    ops: ["connect", "disconnect", "emit", "list", "await"],
    classes: ["Object"],
    members: [
      "connect",
      "disconnect",
      "emit_signal",
      "get_signal_list",
      "get_signal_connection_list",
      "has_signal",
      "is_connected",
    ],
    side: "editor",
    note: "CONNECT_PERSIST for a connection between two nodes of the edited scene, so it saves with the scene; a singleton or object-handle source connects live and reports persisted: false.",
  },
  {
    tool: "gd_script_create",
    classes: ["Script", "GDScript"],
    members: ["source_code", "reload"],
    side: "editor",
  },
  { tool: "gd_script_attach", classes: ["Object"], members: ["set_script"], side: "editor" },
  { tool: "gd_resource_create", classes: ["ResourceSaver"], members: ["save"], side: "editor" },
  { tool: "gd_resource_set_property", classes: ["ResourceLoader"], members: ["load"], side: "editor" },
  {
    tool: "gd_project_get_setting",
    classes: ["ProjectSettings"],
    members: ["get_setting", "has_setting", "get_property_list"],
    side: "editor",
  },
  {
    tool: "gd_project_set_setting",
    classes: ["ProjectSettings"],
    members: ["set_setting", "save", "set_initial_value"],
    side: "editor",
  },
  {
    tool: "gd_autoload",
    ops: ["list", "add", "remove"],
    classes: ["ProjectSettings"],
    members: [],
    side: "editor",
    note: "Settings-file-backed writes under autoload/*, not EditorInterface calls.",
  },
  {
    tool: "gd_input_map",
    ops: ["list", "add_action", "remove_action", "add_event", "remove_event"],
    classes: ["InputMap"],
    members: [],
    side: "editor",
    note: "Writes input/* in project.godot; the editor's live InputMap is deliberately not reloaded (docs/api-gaps.md).",
  },
  {
    tool: "gd_editor_plugin",
    ops: ["list", "enable", "disable"],
    classes: ["EditorInterface"],
    members: ["set_plugin_enabled", "is_plugin_enabled"],
    side: "editor",
    note: "The list op reads each addon's plugin.cfg through ConfigFile; EditorPlugin itself is authored in a project script, not driven from here.",
  },
  {
    tool: "gd_translations",
    ops: ["list", "add", "remove", "remap_add", "remap_remove", "set_locale"],
    classes: ["ProjectSettings"],
    members: [],
    side: "editor",
    note: "Settings-file-backed writes under internationalization/locale/*, which is what the Localization tab edits. POT extraction is EditorNode's own generator with no scripted entry point (docs/api-gaps.md).",
  },
  { tool: "gd_asset_add", classes: ["EditorFileSystem"], members: ["scan", "get_filesystem", "update_file"], side: "editor" },
  { tool: "gd_asset_reimport", classes: ["EditorFileSystem"], members: ["reimport_files"], side: "editor" },
  {
    tool: "gd_import_settings",
    ops: ["get", "set"],
    classes: ["ConfigFile"],
    members: ["load", "save", "get_value", "set_value", "has_section", "has_section_key", "get_section_keys"],
    side: "editor",
    note: "An .import sidecar is a ConfigFile, so this is the class the handler actually drives. The importer's own option list stays out of reach: ResourceImporter has no handle (docs/api-gaps.md).",
  },
  {
    tool: "gd_file_move",
    classes: ["ResourceUID"],
    members: ["get_id_path", "set_id"],
    side: "editor",
  },
  {
    tool: "gd_file_move",
    classes: ["DirAccess"],
    members: ["rename_absolute"],
    side: "editor",
  },
  { tool: "gd_file_delete", classes: ["DirAccess"], members: ["remove_absolute"], side: "editor" },
  {
    tool: "gd_debug",
    ops: ["set_breakpoint", "clear_breakpoint", "list_breakpoints", "break", "continue", "step_over", "step_into", "stack", "vars"],
    classes: ["EditorDebuggerSession"],
    members: ["set_breakpoint", "is_breaked", "is_active", "send_message"],
    side: "editor",
  },
  {
    tool: "gd_editor_select",
    ops: ["set", "add", "clear"],
    classes: ["EditorSelection"],
    members: ["add_node", "remove_node", "clear", "get_selected_nodes"],
    side: "editor",
  },
  {
    tool: "gd_editor_inspect",
    classes: ["EditorInterface"],
    members: ["inspect_object", "edit_resource", "edit_node"],
    side: "editor",
  },
  { tool: "gd_editor_open_script", classes: ["EditorInterface"], members: ["edit_script", "get_script_editor"], side: "editor" },
  {
    tool: "gd_editor_set_main_screen",
    ops: ["2D", "3D", "Script", "Game", "AssetLib"],
    classes: ["EditorInterface"],
    members: ["set_main_screen_editor"],
    side: "editor",
  },
  {
    tool: "gd_editor_get_state",
    classes: ["EditorInterface"],
    members: ["get_open_scenes", "get_edited_scene_root", "get_selection", "is_playing_scene"],
    side: "editor",
  },
  {
    tool: "gd_play",
    classes: ["EditorInterface"],
    members: ["play_main_scene", "play_current_scene", "play_custom_scene", "is_playing_scene"],
    side: "editor",
  },
  { tool: "gd_stop", classes: ["EditorInterface"], members: ["stop_playing_scene"], side: "editor" },
];
