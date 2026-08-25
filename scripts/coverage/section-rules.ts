// How a tutorial section heading is tiered.
//
// The sweep is exhaustive at heading level, so every heading on every in-scope
// page lands in exactly one of three buckets: excluded (the area is not
// automatable through an engine API at all), concept (the heading explains
// something rather than telling the reader to do something), or an action with a
// tier. Rules are ordered and the first match wins; anything that matches
// nothing is reported as "unclassified" rather than quietly assumed covered,
// which is what keeps the sweep honest as the docs change.
//
// Precedence is the whole design here. Specific rules must precede the generic
// "this is a node property" catch-alls, or a heading like "Using the Import
// dock" is claimed as covered by gd_scene_node_set_property on the strength of
// the words "using the".

export type Tier = "T0" | "T1" | "T2" | "T3" | "T4" | "T5";

export interface SectionRule {
  id: string;
  kind: "action" | "concept";
  tier: Tier;
  /** Which tool reaches it, or why nothing does. */
  via: string;
  /** Restrict the rule to pages whose id starts with one of these. */
  pages?: string[];
  /** Case-insensitive substrings matched against page id and heading. */
  match?: string[];
}

/**
 * Areas excluded from the denominator, each with the reason stated. These
 * describe work that happens outside a running engine process, so no in-process
 * bridge could reach them regardless of design.
 */
export const EXCLUDED_AREAS: Record<string, string> = {
  "tutorials/math": "Mathematical background, not engine actions.",
  "tutorials/best_practices": "Design guidance, no discrete engine action.",
  "tutorials/migrating": "Release-to-release upgrade notes about API changes.",
  "tutorials/troubleshooting": "Host and driver problems outside the engine API.",
  "tutorials/performance": "Profiling and optimisation advice, not discrete actions.",
  "tutorials/platform": "Platform SDK integration (Android/iOS/Web plugins) built outside the editor.",
  "tutorials/index": "Table of contents.",
  "getting_started/introduction": "Conceptual orientation to the engine.",
};

/** Headings that explain rather than instruct, matched on the heading alone. */
const CONCEPT_TITLES = [
  "introduction",
  "intro",
  "overview",
  "summary",
  "conclusion",
  "prerequisites",
  "contents",
  "further reading",
  "going further",
  "exploring the manual",
  "advantages",
  "disadvantages",
  "limitations",
  "reference",
  "background",
  "terminology",
  "glossary",
  "comparison",
  "next steps",
  "see also",
  "notes",
  "caveats",
  "troubleshooting",
  "common problems",
  "tips",
  "principles",
  "how it works",
  "how does it",
  "what is",
  "what can",
  "what this",
  "why ",
  "should i",
  "which ",
  "differences",
  "difference between",
  "example",
  "examples",
  "supported",
  "list of",
  "available",
  "requirements",
  "features",
  "use cases",
  "about",
  "structure of",
  "problems of",
  "precision errors",
  "who are",
  "so many controls",
  "the nature of",
  "jitter",
  "stutter",
  "input lag",
  "specification",
  "quick start guide",
  "getting started",
  "step 1",
  "step 2",
  "step 3",
  "code checkpoint",
  "your first",
  "complete script",
  "checking the results",
  "trying the plugin",
  "try the plugin",
  "putting it together",
  "putting it all together",
  // Phase 25. Two tails on the plugin pages that instruct nothing: "Going
  // beyond" is an invitation to keep exploring, and "Important information" is
  // the caveat that a tool script's dependencies must also be tool scripts.
  "going beyond",
  "important information",
  "more information",
  "reporting ",
];

const CONCEPT_RULES: SectionRule[] = CONCEPT_TITLES.map((needle) => ({
  id: `concept:${needle.trim()}`,
  kind: "concept",
  tier: "T0",
  via: "explanatory prose, not an action",
  match: [needle],
}));

/** Work the docs describe doing in another program entirely. */
const EXTERNAL_RULES: SectionRule[] = [
  {
    id: "external:dcc",
    kind: "concept",
    tier: "T0",
    via: "performed in Blender, Maya, or another modelling tool, outside the engine",
    match: ["blender", "maya", "3ds max", "escn", "model export considerations", "exporting textures separately", "unwrap from your 3d modeling software"],
  },
  {
    id: "external:csharp",
    kind: "concept",
    tier: "T0",
    via: "C#/.NET workflow driven by an external SDK and IDE",
    match: ["c_sharp", "c# ", "csharp", ".net", "nuget", "rider", "visual studio", "external editor", "emacs", "vscode"],
  },
  {
    id: "external:gdextension",
    kind: "concept",
    tier: "T0",
    via: "GDExtension authoring is a compile-time C++ workflow outside the editor",
    match: ["gdextension", "compiling", "scons", "custom module"],
  },
  {
    id: "external:vcs",
    kind: "concept",
    tier: "T0",
    via: "version control performed by git, outside the engine",
    match: ["version control", "git plugin", "exclude from vcs"],
  },
  {
    id: "external:video",
    kind: "concept",
    tier: "T0",
    via: "video transcoding performed by ffmpeg after the engine has written frames",
    match: ["ffmpeg", "converting ogv", "converting png", "resizing video", "reducing framerate", "output format", "post-processing steps"],
  },
  {
    id: "external:platform_sdk",
    kind: "concept",
    tier: "T0",
    via: "platform SDK setup (JDK, Android SDK, Xcode, signing) performed outside the engine",
    match: [
      "gradle",
      "openjdk",
      "android sdk",
      "xcode",
      "code signing",
      "notariz",
      "provisioning",
      "apple developer",
      "keystore",
      "ico file",
      "taskbar icon",
      "file icon",
      "launcher icon",
      "google play",
      "app store",
      "entitlement",
      "sdk location",
      "xcode-select",
    ],
  },
  {
    // "Finding plugins" joined this in phase 25: its body is the Asset Library
    // website and a GitHub Releases tab, which is the same browse-and-download
    // step "downloading demos" already names.
    id: "external:distribution",
    kind: "concept",
    tier: "T0",
    via: "packaging and distribution performed by platform tooling outside the engine",
    match: ["installer", "portable application", "distribution size", "sharing the finished game", "downloading demos", "asset library", "finding plugins"],
  },
  {
    // Phase 25. The gettext page's maintenance half is a run of command-line
    // invocations of tools installed from Homebrew or a distro package manager:
    // msginit creates a messages file, msgmerge updates one against the
    // template, msgfmt validates and compiles. Godot is not running for any of
    // them. Grading them "eval only" said the bridge fell short of something it
    // was never in a position to do -- the same reason external:video does not
    // count ffmpeg against the engine.
    id: "external:gettext_cli",
    kind: "concept",
    tier: "T0",
    via: "the gettext command-line tools (msginit, msgmerge, msgfmt) run on the host, outside the engine",
    pages: ["tutorials/i18n"],
    match: [
      "installing gettext tools",
      "creating a messages file",
      "updating message files",
      "checking the validity",
      "binary mo files",
      "updating po files",
    ],
  },
];

/** A dedicated tool performs this action. */
const T0_RULES: SectionRule[] = [
  {
    id: "t0:play",
    kind: "action",
    tier: "T0",
    via: "gd_play / gd_stop",
    match: ["running the scene", "running the game", "run the project", "playing the scene", "testing the scene", "running the editor"],
  },
  {
    id: "t0:export",
    kind: "action",
    tier: "T0",
    via: "gd_export_presets / gd_export_project",
    pages: ["tutorials/export"],
    match: ["export", "preset", "pck", "packaging", "dedicated server"],
  },
  {
    id: "t0:debugger",
    kind: "action",
    tier: "T0",
    via: "gd_debug",
    match: ["breakpoint", "debugger", "step over", "stack trace", "debugging"],
  },
  {
    id: "t0:input_map",
    kind: "action",
    tier: "T0",
    via: "gd_input_map",
    match: ["input action", "inputmap", "input map", "keyboard shortcut", "capturing actions"],
  },
  {
    id: "t0:autoload",
    kind: "action",
    tier: "T0",
    via: "gd_autoload",
    match: ["autoload", "registering autoloads"],
  },
  // Phase 15. These precede the T2 page rules below, so the headings they name
  // are graded on the tool that reaches them while the rest of each page still
  // falls through to the catch-all that describes what is genuinely left.
  {
    // Only headings that name the act of toggling. "plugin.cfg" is a filename
    // rather than an action and appears throughout the authoring tutorials, so
    // this rule stays narrow and lets t1:plugin_authoring grade them on the
    // composition that actually writes one. Before phase 25 that backstop was
    // T2 and this comment warned that it could not correct an overstatement;
    // it is T1 now and the caution no longer applies, but the split still does,
    // because enabling a plugin and authoring one are different actions.
    id: "t0:plugin_toggle",
    kind: "action",
    tier: "T0",
    via: "gd_editor_plugin",
    pages: ["tutorials/plugins"],
    match: ["enabling a plugin", "enable the plugin", "activating a plugin"],
  },
  {
    // Deliberately not "importing translations" or "testing translations":
    // both are already claimed by more specific rules above (the import
    // pipeline, and gd_window's locale accessors), and both were already T0.
    // Taking them would change the attribution without changing the grade.
    id: "t0:translation_registration",
    kind: "action",
    tier: "T0",
    via: "gd_translations",
    match: [
      "translation remap",
      "resource remap",
      "localizing resources",
      "csv file as a translation",
      "translating the project name",
      "adding a translation",
      "fallback locale",
    ],
  },
  {
    id: "t0:project_settings",
    kind: "action",
    tier: "T0",
    via: "gd_project_get_setting / gd_project_set_setting",
    match: [
      "project setting",
      "setting the main scene",
      "changed defaults",
      "project setup",
      "setting up the project",
      "creating a project",
      "setting the project path",
      "large world coordinates",
      "physics tick rate",
      "power saving prevention",
      "switching between renderers",
    ],
  },
  {
    id: "t0:tilemap_cells",
    kind: "action",
    tier: "T0",
    via: "gd_tilemap",
    match: ["using tilemaps", "gridmap", "placing tiles", "painting tiles"],
  },
  {
    // Phase 23. Before it, the TileMap editor's paint tools genuinely had no
    // semantic equivalent: gd_tilemap wrote one cell per call, so Line and
    // Bucket Fill were geometry an agent had to reimplement and then spend a
    // round trip per cell on. Scattering, and the terrain connections the page
    // calls autotiling, were graded T1 by two generic rules that won them on
    // the substring "using " rather than on anything about tilemaps.
    //
    // Page-scoped and matched on the tool names themselves, because the needles
    // that identify these headings ("paint", "line", "selection") are ordinary
    // words elsewhere. The patterns heading is deliberately not here: see
    // t1:tilemap_patterns.
    id: "t0:tilemap_paint",
    kind: "action",
    tier: "T0",
    via: "gd_tilemap / gd_scene_tilemap (paint, line, rect, bucket_fill, scatter, terrain_connect, terrain_path, fix_invalid_tiles, get_cell as the picker, source_id -1 as the eraser)",
    pages: ["tutorials/2d/using_tilemaps"],
    match: [
      "paint",
      "selection",
      "line",
      "rectangle",
      "bucket fill",
      "picker",
      "eraser",
      "terrains",
      "missing tiles",
    ],
  },
  {
    id: "t0:audio_bus",
    kind: "action",
    tier: "T0",
    via: "gd_audio",
    match: ["audio bus", "bus layout", "bus rearrangement", "reverb bus", "playback of audio through a bus", "adding effects"],
  },
  {
    id: "t0:animation_play",
    kind: "action",
    tier: "T0",
    via: "gd_animation",
    match: ["animationplayer", "controlling the animation in code", "controlling from code", "playing an animation", "sprite animation", "animating the mobs", "character animation", "the float animation"],
  },
  {
    id: "t0:navigation",
    kind: "action",
    tier: "T0",
    via: "gd_physics (nav_bake, nav_path)",
    match: [
      "navigation mesh",
      "navigationregion",
      "navigationagent",
      "navigationpath",
      "navigationmap",
      "navigation map",
      "pathfinding",
      "pathfollowing",
      "path simplification",
      "agent avoidance",
    ],
  },
  {
    id: "t0:physics_query",
    kind: "action",
    tier: "T0",
    via: "gd_physics (raycast, intersect_*)",
    match: ["raycast", "ray-casting", "ray casting", "intersect", "space state", "detecting collisions", "move_and_collide"],
  },
  {
    id: "t0:networking",
    kind: "action",
    tier: "T0",
    via: "gd_http_request / gd_websocket / gd_multiplayer",
    pages: ["tutorials/networking"],
    match: ["http", "websocket", "multiplayer", "rpc", "server", "client", "connection", "lobby", "authentication", "channel"],
  },
  {
    id: "t0:scene_edit",
    kind: "action",
    tier: "T0",
    via: "gd_scene_* / gd_node_*",
    match: [
      "creating your first scene",
      "creating the player scene",
      "node structure",
      "node setup",
      "scene instance",
      "creating instances",
      "instancing",
      "adding a camera",
      "scene inheritance",
      "changing a node's properties",
      "editing scenes and instances",
      "scene setup",
      "scene organization",
      "spawning mobs",
      "spawning monsters",
      "the main game scene",
      "adding our player body",
      "adding a floor",
    ],
  },
  {
    id: "t0:signals",
    kind: "action",
    tier: "T0",
    via: "gd_scene_signal / gd_signal",
    match: ["signal", "connecting hud"],
  },
  {
    id: "t0:script_edit",
    kind: "action",
    tier: "T0",
    via: "gd_script_create / gd_script_attach / gd_script_validate",
    match: [
      "creating a new script",
      "creating your first script",
      "the script file",
      "script template",
      "attach a script",
      "creating a c# script",
      "main script",
      "enemy script",
      "necessary code",
      "adding unit tests",
    ],
  },
  {
    id: "t0:window",
    kind: "action",
    tier: "T0",
    via: "gd_window",
    match: ["window size", "fullscreen", "window mode", "constraining the window size", "window focus", "spawning multiple windows", "hiding the window"],
  },
  {
    id: "t0:locale",
    kind: "action",
    tier: "T0",
    via: "gd_window (locale_get, locale_set)",
    match: ["automatically setting a language", "locale vs", "testing translations", "translationserver", "locale code"],
  },
  {
    id: "t0:asset_ingest",
    kind: "action",
    tier: "T0",
    via: "gd_asset_add / gd_asset_reimport",
    match: ["importing assets in godot", "reimporting multiple assets", "automatic reimport", "import process", "files generated", "ignoring specific folders"],
  },
  {
    id: "t0:file_ops",
    kind: "action",
    tier: "T0",
    via: "gd_file_move / gd_file_delete",
    match: ["erasing a scene", "organizing the project", "project organization"],
  },
  {
    id: "t0:pause",
    kind: "action",
    tier: "T0",
    via: "gd_pause / gd_step_frames / gd_set_time_scale",
    match: ["pause (f9)", "frame advance", "game speed", "quitting", "handling quit requests", "quit notification"],
  },
  {
    // Split out of the old t2:import_options on one line: a heading is T0 here
    // only when the action it names is a single [params] key/value in an
    // .import sidecar, which is exactly what gd_import_settings reads and
    // writes. Headings that need a sub-resource written, or a key outside
    // [params], stay behind in t2:import_authoring. Plugin authoring used to
    // stay behind there too; phase 25 moved it to t1:plugin_authoring, so that
    // rule is now about the sidecar alone.
    id: "t0:import_options",
    kind: "action",
    tier: "T0",
    via: "gd_import_settings (get/set on the .import sidecar's [params])",
    match: [
      "import dock",
      "import option",
      "convert colors with editor theme",
      "import parameter",
      "advanced import settings",
      "import configuration",
      "import workflow",
      "changing import",
      "changing default import",
      "import hint",
      "import script",
      "importing 3d scenes",
      "importing images",
      "importing audio",
      "importing translations",
      "retargeting",
      "bone renamer",
      "rename bones",
      "unmapped bones",
      "unimportant positions",
      "bone transform",
      "normalize position tracks",
      "roughness limiter on import",
      "node type customization",
      "filter script",
      "optimizer",
      "assets pipeline",
      "on image import",
    ],
  },
];

/** Nothing in the surface reaches it. */
const T5_RULES: SectionRule[] = [
  {
    id: "t5:gizmo",
    kind: "action",
    tier: "T5",
    via: "no tool; 3D gizmo authoring is an editor-plugin surface with no runtime equivalent",
    match: ["gizmo"],
  },
  {
    id: "t5:xr_device",
    kind: "action",
    tier: "T5",
    via: "no tool; requires XR hardware and a runtime the bridge cannot simulate",
    pages: ["tutorials/xr"],
    match: [
      "openxr",
      "webxr",
      "openvr",
      "tiltfive",
      "headset",
      "passthrough",
      "hand tracking",
      "action map",
      "binding modifier",
      "haptic",
      "arcore",
      "room scale",
      "xr tools",
      "mobile vr",
      "vendors plugin",
      "deploying to android",
      "locomotion",
      "teleport",
      "direct movement",
      "projection matrix",
      "xr start script",
      "session begun",
      "visible state",
      "focused state",
      "stopping state",
      "pose recentered",
      "environment blend",
      "shadow to opacity",
    ],
  },
];

/** Only the editor's own control tree reaches it. */
const T3_RULES: SectionRule[] = [
  {
    id: "t3:editor_ui",
    kind: "action",
    tier: "T3",
    via: "gd_editor_ui (tier-2 control-tree driving); no semantic tool exists",
    match: [
      "dock",
      "editor layout",
      "editor settings",
      "customizing the interface",
      "customizing editor",
      "main screen",
      "bottom panel",
      "inspector",
      "movie maker",
      "creating movies",
      "game embedding",
      "profiler",
      "editor feature",
      "managing editor features",
      "recovery mode",
      "project manager",
      "script editor",
      "interaction mode",
      "opening the tilemap editor",
      "select mode",
      "selection visibility",
      "camera override",
      "mute game audio",
      "previewing in the editor",
      "show the drawing while editing",
    ],
  },
];

/**
 * Phase 25: the regrade of the last two T2 clusters.
 *
 * These ran as one T2 backstop per page, which meant a page was graded on its
 * hardest heading rather than heading by heading. Reading all 70 bodies found
 * six different things mixed together, so the block is ordered specific to
 * general and the residue of each page is claimed only at the tier its leftover
 * headings actually sit at.
 *
 * The load-bearing finding is on the plugin side. `gd_editor_plugin` goes
 * through `EditorInterface::set_plugin_enabled` rather than only writing
 * `editor_plugins/enabled`, so enabling instantiates the plugin script and runs
 * its `_enter_tree` -- which `bun run phase15` has demonstrated since phase 15,
 * and `bun run phase25` now drives all the way to a reimport. `_enter_tree` is
 * where these pages put `add_import_plugin` and `add_autoload_singleton`, so
 * the registration has no *dedicated* verb but is not unreached: writing
 * `plugin.cfg` is gd_asset_add, writing the script is gd_script_create, and the
 * engine performs the registration itself. It also persists, because the
 * project's own plugin does it, which is the objection the old T2 backstop
 * raised against a registration performed from the bridge.
 *
 * Placed before T2_RULES rather than before T0_RULES on purpose. Everything the
 * earlier blocks already grade correctly on these pages keeps its rule --
 * `t0:plugin_toggle` on "Enabling a plugin", `t0:autoload` on registering
 * autoloads, `t3:editor_ui` on the dock, inspector and main-screen surfaces,
 * `t5:gizmo` on the gizmo page -- and only what would have fallen to a page
 * backstop is reconsidered here.
 */
const PHASE25_RULES: SectionRule[] = [
  {
    // Before the project-settings rule below, because the page id contains
    // "pseudolocalization" and so every heading on the page matches its needle.
    // This one is TranslationServer's own properties after the project is
    // running, which is a singleton call rather than a stored setting.
    id: "t1:pseudolocalization_runtime",
    kind: "action",
    tier: "T1",
    via: "gd_node_call / gd_scene_node_call with target: singleton:TranslationServer (pseudolocalization_enabled and the pseudolocalization accessors)",
    pages: ["tutorials/i18n/pseudolocalization"],
    match: ["at runtime"],
  },
  {
    // Both headings name their own mechanism. "Pseudolocalization
    // configurations" lists "the pseudolocalization properties that can be
    // configured through project settings", and the break-iterator heading says
    // to enable Include Text Server Data under Internationalization > Locale.
    // A stored project setting is gd_project_set_setting, not eval.
    //
    // "Enabling and configuring pseudolocalization" is swept up here too. It
    // was T1 on t1:node_property before this phase, which is the wrong tool for
    // a ProjectSettings key; correcting it is the same kind of predating fix
    // phase 24 made, and leaving it would have split one page across two
    // answers for the same action.
    id: "t0:i18n_project_settings",
    kind: "action",
    tier: "T0",
    via: "gd_project_get_setting / gd_project_set_setting (internationalization/pseudolocalization/* and internationalization/locale/include_text_server_data)",
    pages: ["tutorials/i18n"],
    match: ["pseudolocalization", "break iterator"],
  },
  {
    // "Loading a messages file in Godot" is Localization > Translations >
    // Add..., which is exactly gd_translations op add -- the same action
    // t0:translation_registration already grades as T0 one page over under the
    // name "Adding a translation". The old rule called it eval-only because the
    // needle "messages file" reached it first. The handler validates the path
    // but not its extension (bridge/src/handlers/editor/translations.rs), so a
    // .po or .mo goes into internationalization/locale/translations the same
    // way a .translation does, which bun run phase25 drives end to end.
    id: "t0:po_registration",
    kind: "action",
    tier: "T0",
    via: "gd_translations (op add registers a .po or .mo alongside imported .translation resources; op set_locale selects it)",
    pages: ["tutorials/i18n"],
    match: ["loading a messages file", "localization using gettext"],
  },
  {
    // Files the reader writes by hand, in a shape the page gives literally:
    // messages.pot with its two required header lines, and the CSV columns that
    // carry plural forms and contexts. gd_asset_add writes a project file and
    // gd_asset_reimport picks it up; the fact that the file happens to be a
    // translation source does not make it a different kind of action.
    id: "t0:i18n_source_authoring",
    kind: "action",
    tier: "T0",
    via: "gd_asset_add writes the .pot or .csv in the documented shape and gd_asset_reimport ingests it",
    pages: ["tutorials/i18n"],
    match: ["manual creation", "formatting", "specifying plural forms", "specifying translation contexts"],
  },
  {
    // The heading is about the Import dock options on a .csv -- compression and
    // the delimiter -- plus Reimport, which is the [params] pair
    // gd_import_settings exists for.
    id: "t0:csv_translation_import",
    kind: "action",
    tier: "T0",
    via: "gd_import_settings on the .csv sidecar (compress, delimiter) plus gd_asset_reimport",
    pages: ["tutorials/i18n"],
    match: ["csv importer"],
  },
  {
    // Graded as an action for as long as the page had a backstop, but its body
    // prescribes nothing: arrows that suggest direction may want mirroring for
    // RTL locales, and otherwise "they can remain the same". Advice about which
    // art to draw, with no engine step attached.
    id: "concept:i18n_icon_advice",
    kind: "concept",
    tier: "T0",
    via: "advice on which artwork needs a mirrored variant, with no engine step",
    pages: ["tutorials/i18n"],
    match: ["localizing icons"],
  },
  {
    // What actually survives of the gettext cluster, and the reason is the one
    // docs/api-gaps.md already settled: POT extraction is EditorNode's own
    // POTGenerator, driven from Localization > Template Generation, and 4.7 has
    // neither POTGenerator nor generate_pot in ClassDB. "POT generation custom
    // plugin" stays with it even though the plugin itself is writable and
    // enablable like any other, because what the plugin does happens "when you
    // hit Generate POT" -- a button nothing can press. Extraction from GDScript
    // stays for the same reason: the annotations are script the agent writes,
    // but the extraction the heading is named for is the unreachable half.
    //
    // Page-scoped in phase 25. Unscoped, the needle "placeholder" won six
    // headings that have nothing to do with translation -- adding cylinders in
    // the 3D tutorial, script template placeholders, GDScript format specifiers
    // -- the same precedence artefact phase 23 found on "using " and phase 24
    // on the editor-panel needles.
    id: "t2:gettext",
    kind: "action",
    tier: "T2",
    via: "gd_translations registers and remaps translations; extracting strings into a POT template is an editor menu action with no scripted entry point (docs/api-gaps.md)",
    pages: ["tutorials/i18n"],
    match: ["po template", "automatic generation", "extracting localizable", "pot generation"],
  },
  {
    // The translation API as the pages themselves present it: tr() and tr_n()
    // with an optional context, String.format() for placeholders, and the four
    // Control properties the bidirectional heading lists by name
    // (text_direction, language, structured_text_bidi_override,
    // layout_direction). Number localisation is TextServer.format_number
    // through the TextServerManager singleton. All of it is a call or a
    // property on an object the generic verbs already address.
    id: "t1:i18n_text_api",
    kind: "action",
    tier: "T1",
    via: "gd_node_call / gd_scene_node_call for Object.tr and tr_n and for TextServer.format_number via singleton:TextServerManager, and gd_scene_node_set_property for the Control text and layout direction properties",
    pages: ["tutorials/i18n"],
    match: [
      "converting keys to text",
      "placeholders",
      "translation contexts",
      "pluralization",
      "bidirectional text",
      "structured text",
      "localizing numbers",
      "making controls resizable",
      "using context",
    ],
  },
  {
    // The one plugin heading that stays. Writing an EditorScript is
    // gd_script_create like any other script, but the heading is named for
    // running it once, and the editor's own answer for that is a menu item.
    // Running arbitrary code once in the editor is what gd_editor_eval is, so
    // this is T2 by definition rather than by omission.
    id: "t2:plugin_authoring",
    kind: "action",
    tier: "T2",
    via: "gd_script_create writes the EditorScript, but running one is an editor menu action; gd_editor_eval is the equivalent",
    pages: ["tutorials/plugins"],
    match: ["one-off scripts", "editorscript"],
  },
  {
    // "Running code in the editor" files under tutorials/plugins but is not
    // about plugins: it is the @tool annotation, exported variables and their
    // setters, and reacting to a resource changing in the inspector. No
    // plugin.cfg appears anywhere on it. Split out so the via names the tool
    // that reaches it, which is the same correction phase 24 made when it moved
    // "Show the drawing while editing" onto t1:draw_tool_script.
    //
    // After the EditorScript rule above, which takes the one heading on this
    // page that a written script does not finish.
    id: "t1:tool_script",
    kind: "action",
    tier: "T1",
    via: "gd_script_create writes the @tool script, its exported variables and their setters; the editor runs it because the annotation is in the file, not because anything registered it",
    pages: ["tutorials/plugins/running_code_in_the_editor"],
    match: [""],
  },
  {
    // Everything else on tutorials/plugins, at the tier the mechanism above
    // supports. Deliberately T1 and not T0: there is no plugin-authoring verb,
    // only a composition of three general ones, and the tier scale exists to
    // say exactly that.
    //
    // Two of these are weaker claims than the registration argument and do not
    // need it. "A custom node" in 4.7 does not call add_custom_type at all --
    // it is a class_name script with an @icon annotation, which the page says
    // "automatically register[s] the node in the Create New Node dialog". The
    // visual shader page is more explicit still: "You do not need to create a
    // plugin.cfg file to register it; instead, create and save a script file
    // and it will be ready to use, provided the custom node is registered with
    // class_name." Both are gd_script_create and nothing else.
    id: "t1:plugin_authoring",
    kind: "action",
    tier: "T1",
    via: "gd_asset_add writes plugin.cfg, gd_script_create writes the EditorPlugin or class_name script, and gd_editor_plugin enable runs _enter_tree so the engine performs the registration itself (bun run phase25); installing a third-party plugin is gd_addon_install, which already fetches a zip and unpacks it into the project",
    pages: ["tutorials/plugins"],
    match: [""],
  },
  // The fallout of page-scoping t2:gettext, and the reason the scoping was not
  // the whole fix. Six headings came loose; three of them landed correctly on
  // t1:script_logic beside the rest of the GDScript format-string page, which
  // is what writing a format string is. Two did not, and are corrected here.
  {
    // Its body adds a Node3D and a MeshInstance3D under it and names them.
    // t1:script_logic won it because "spawn" matches the page id, and the
    // heading is the one on that page that is not about a script.
    id: "t1:placeholder_geometry",
    kind: "action",
    tier: "T1",
    via: "gd_node_add plus gd_scene_node_set_property; the heading adds a Node3D and a MeshInstance3D under it",
    pages: ["getting_started/first_3d_game/05.spawning_mobs"],
    match: ["placeholder cylinders"],
  },
  {
    // Both sit under "List of template placeholders", which is already a
    // concept, and both are that list: one a table of the placeholder names a
    // template may contain, the other a note that the 3.x type placeholders no
    // longer work in 4.x. A parent graded as prose with two children graded as
    // actions was incoherent whichever way it was read.
    id: "concept:template_placeholders",
    kind: "concept",
    tier: "T0",
    via: "the placeholder reference under 'List of template placeholders', which is itself prose",
    pages: ["tutorials/scripting/creating_script_templates"],
    match: ["base placeholders", "type placeholders"],
  },
];

/** No semantic tool; only arbitrary evaluation reaches it. */
const T2_RULES: SectionRule[] = [
  {
    // The residue of the old t2:import_options, after t0:import_options took
    // the headings that are a single [params] value.
    //
    // Phase 25 measured what is actually in the way, because the old reason
    // ("needs an import plugin") stopped being true once t1:plugin_authoring
    // showed a plugin is writable and enablable. Two distinct walls are left,
    // and neither is the plugin:
    //
    // - The sub-resource options live under `_subresources`, a real
    //   ResourceImporterScene property in 4.7 (a Dictionary keyed by nodes,
    //   meshes, animations, materials) that the Import dock hides. It sits in
    //   the sidecar's [params] like any other option, so gd_import_settings is
    //   the right shape for it, but nothing has measured whether the key is
    //   present to write or whether a nested Dictionary survives the JSON
    //   conversion. Unverified, so it is not claimed (docs/api-gaps.md).
    // - "Using animation libraries" is not a [params] value at all: its body
    //   changes the Import dock's "Import As" dropdown, which is the [remap]
    //   importer key, and write_import_settings writes PARAMS_SECTION only.
    //
    // "Extracting materials to separate files" has a third: the .tres must
    // exist before use_external/path names it, and writing it is the Advanced
    // Import Settings dialog's own step.
    //
    // The "import plugin" needle went with phase 25: it only ever won the
    // "Import plugins" page title, which is plugin authoring rather than an
    // import option and is graded with the rest of tutorials/plugins now.
    id: "t2:import_authoring",
    kind: "action",
    tier: "T2",
    via: "gd_import_settings reads and writes the .import sidecar's [params]; these need `_subresources` (present in 4.7 but unmeasured), the [remap] importer key, or a file the Advanced Import Settings dialog writes; gd_editor_eval only",
    match: [
      "scene inheritance",
      "animation libraries",
      "slices",
      "extracting materials",
      "save to file",
    ],
  },
  {
    // Narrowed in phase 14, and corrected in phase 19. Phase 14 cut it down to
    // the compute pipeline and rested the T2 on the RID gap; phase 19 closed
    // that gap, and reading the one heading this rule still won shows it never
    // went through a RID at all. It sits under Introduction on the renderers
    // page and explains which renderer runs on which driver. The action beside
    // it, choosing a renderer, is a project setting and is already graded as
    // one by t0:project_settings on the next heading down.
    id: "concept:renderer_layers",
    kind: "concept",
    tier: "T0",
    via: "renderer and driver architecture prose, not an action",
    pages: ["tutorials/rendering/renderers"],
    match: ["renderers, rendering drivers"],
  },
  {
    id: "t1:resource_method",
    kind: "action",
    tier: "T1",
    via: "gd_resource_call and gd_resource_get_property",
    match: [
      "meshlibrary",
      "mesh library",
      "material",
      "packedscene",
      "curve2d",
      "curve3d",
      "gradient",
      "animation library",
      "procedural geometry",
      "generating a rectangle",
      "surfacetool",
      "arraymesh",
      "custom meshes",
      "converting to meshinstance",
      "converting sprite2ds",
      "2d meshes",
      "multimesh",
      "csg",
      "cutout animation",
      "ik chain",
      "skeletal deform",
      "completing the skeleton",
      "creating the skeleton",
      "creating the polygons",
      "deforming the polygons",
      "internal vertices",
      "making of gbot",
      "font",
      "msdf",
      "mipmap",
      "emoji",
    ],
  },
  {
    id: "t1:singleton",
    kind: "action",
    tier: "T1",
    via: "gd_node_call / gd_scene_node_call with target: singleton:<Class>",
    match: [
      "renderingserver",
      "physicsserver",
      "navigationserver",
      "audioserver",
      "displayserver",
      "xrserver",
      "resourceloader",
      "resourcesaver",
      "input singleton",
      "javaclasswrapper",
      "javascriptbridge",
      "background loading",
      "runtime file loading",
      "saving and reading data",
      "file logging",
      "accessing files in the project",
      "plain text and binary files",
      "serialization",
      "json",
      "vibration",
      "motion sensor",
      "gyroscope",
      "accelerometer",
      "led color",
      "mouse cursor",
      "cursor list",
      "hardware display coordinates",
      "mouse and input coordinates",
    ],
  },
];

/**
 * Phase 24: custom drawing. `gd_draw` puts the CanvasItem draw verbs on the
 * target node itself rather than on an overlay beside it, which is what the
 * page is actually about, so the primitive headings are reached.
 *
 * Its own block, before T0_RULES, because the ordering inside it is the whole
 * point. The needle that catches the drawing headings is the word "drawing",
 * and three headings on the same page contain it while being about writing a
 * script rather than drawing a shape. Those are taken first, so the tool claims
 * only what it reaches.
 */
const PHASE24_RULES: SectionRule[] = [
  {
    // "Show the drawing while editing" was T3 on t3:editor_ui before this
    // phase, on a needle meant for editor panels. Its subject is the @tool
    // annotation making a script run in the editor, which is a script the
    // agent writes -- the same correction phase 23 made when t1:node_add had
    // won two headings on the substring "using ".
    id: "t1:draw_tool_script",
    kind: "action",
    tier: "T1",
    via: "gd_script_create writes the @tool script whose _draw() runs in the editor and whose _process() animates it; the drawing itself is then part of the scene rather than something a tool holds",
    pages: ["tutorials/2d/custom_drawing_in_2d"],
    match: ["tools", "show the drawing while editing", "animation"],
  },
  {
    // Understated on purpose. gd_draw redraws its own overlay whenever the
    // command list changes, so an agent never issues this call, but the
    // heading's subject is the call and T1 is already "not a gap".
    id: "t1:draw_redraw",
    kind: "action",
    tier: "T1",
    via: "gd_node_call queue_redraw; gd_draw redraws its own overlay on every write, and batch with replace swaps the list in one frame",
    pages: ["tutorials/2d/custom_drawing_in_2d"],
    match: ["updating"],
  },
  {
    id: "t0:canvas_draw",
    kind: "action",
    tier: "T0",
    via: "gd_draw (line, dashed_line, polyline, multiline, arc, circle, ellipse, rect, polygon, colored_polygon, string, texture_rect, set_transform, and batch for many in one call), in the target node's own local space",
    pages: ["tutorials/2d/custom_drawing_in_2d", "tutorials/2d/2d_antialiasing"],
    // "Antialiased drawing" lands here rather than staying a gap because both
    // halves of what the page prescribes are reachable: the per-verb
    // antialiased parameter where 4.7 offers one, and gd_render viewport_set
    // msaa_2d where it does not, which is the workaround the page itself names.
    match: ["drawing", "coordinates and line width"],
  },
];

/** Reachable generically through reflection, with no dedicated verb. */
const T1_RULES: SectionRule[] = [
  {
    // Sub-headings of "Multiple TileMapLayers and settings", listing the
    // TileMapLayer inspector groups. They fell into the old whole-page T2 rule
    // only because their one-word titles carry none of t1:node_property's
    // keywords, so they were graded "eval only" while being plain properties.
    id: "t1:tilemap_layer_properties",
    kind: "action",
    tier: "T1",
    via: "gd_scene_node_set_property / gd_node_set_property on TileMapLayer",
    pages: ["tutorials/2d/using_tilemaps"],
    match: ["rendering", "physics", "navigation"],
  },
  {
    // Corrected in phase 18, by reading all six heading bodies rather than by
    // matching method names. The rule used to grade them T5 on the strength of
    // AccessibilityServer being a singleton nothing could target, which stopped
    // being true in phase 10 -- but the pages do not go through
    // AccessibilityServer at all, and the mechanisms differ per heading:
    // text to speech is DisplayServer.tts_*, desktop notifications are
    // OS.execute (the page states Godot has no native API), the system tray is
    // a StatusIndicator node, the global menu is MenuBar.prefer_global_menu,
    // client-side decorations are the display/window/size/extend_to_title
    // project setting, and the screen reader is
    // accessibility/general/accessibility_support plus Control's
    // accessibility_name and accessibility_description.
    //
    // T1 is a floor, not a ceiling: the two project-setting headings are
    // arguably T0 through gd_project_set_setting. Understating there costs
    // nothing, because T0 and T1 are both "not a gap", and one rule carries one
    // tier. The singleton half needs no new acceptance -- `bun run phase10`
    // already drives singleton dispatch with --disable-eval.
    id: "t1:system_integration",
    kind: "action",
    tier: "T1",
    via: "reachable without eval, by three different mechanisms: singleton:DisplayServer for text to speech and singleton:OS execute for desktop notifications (accepted by bun run phase10), a StatusIndicator or MenuBar node for the tray and the global menu, and project settings for client-side decorations and screen reader support",
    match: ["screen reader", "accessibility", "text to speech", "desktop notification", "system tray", "global menu", "client-side decoration"],
  },
  {
    id: "t1:script_logic",
    kind: "action",
    tier: "T1",
    via: "gd_script_create plus gd_node_call; the action is ordinary script logic",
    match: [
      "in code",
      "from code",
      "with code",
      "coding",
      "gdscript",
      "_process",
      "_ready",
      "_init",
      "script",
      "moving the player",
      "movement",
      "jumping",
      "squashing",
      "killing the player",
      "removing monsters",
      "removing old creeps",
      "retrying",
      "score",
      "ending the game",
      "spawn",
      "simulate",
      "traversal",
      "evaluating",
      "manipulating transforms",
      "obtaining information",
      "interpolation",
    ],
  },
  {
    id: "t1:node_property",
    kind: "action",
    tier: "T1",
    via: "gd_scene_node_set_property / gd_node_set_property",
    match: [
      "property",
      "properties",
      "configure",
      "configuring",
      "setting up",
      "set up",
      "setup",
      "adjust",
      "enabling",
      "enable",
      "disabling",
      "disable",
      "option",
      "options",
      "setting",
      "settings",
      "parameter",
      "parameters",
      "mode",
      "size",
      "scale",
      "offset",
      "anchor",
      "alignment",
      "color",
      "texture",
      "lifetime",
      "amount",
      "visibility",
      "layer",
      "mask",
      "shadow",
      "light",
      "antialiasing",
      "collision shape",
      "particle",
      "attractor",
      "emission",
      "trail",
      "turbulence",
      "container",
      "stretch",
      "resolution",
      "viewport",
      "canvas",
      "transform",
      "coordinate",
      "camera",
      "joint",
      "ragdoll",
      "cloak",
      "softbody",
      "worldboundary",
      "area3d",
      "spring arm",
      "decoration",
      "gameplay element",
      "fade",
      "blend",
      "bbcode",
      "text effect",
      "url",
      "bullet",
      "hdr",
      "tonemap",
      "variable rate shading",
      "lod",
      "draw pass",
      "sub-emitter",
      "axis",
      "rotation",
      "tilt",
      "sprite sheet",
      "parallax",
      "repeat",
      "audiostream",
      "filter",
      "limiter",
      "decibel",
      "doppler",
    ],
  },
  {
    id: "t1:node_add",
    kind: "action",
    tier: "T1",
    via: "gd_node_add plus gd_scene_node_set_property",
    match: ["adding", "add a", "add the", "creating", "create a", "using the", "using a", "using ", "nodes", "node"],
  },
];

/**
 * Page-scoped sweeps for the residue the keyword rules above do not reach.
 * These run last, so they only ever claim headings nothing else matched, which
 * is why they can be broad: on these pages every remaining heading genuinely
 * belongs to the tier named.
 */
const RESIDUE_RULES: SectionRule[] = [
  {
    id: "t0:import_option_names",
    kind: "action",
    tier: "T0",
    via: "gd_import_settings; the residue on these pages is individual .import options",
    pages: ["tutorials/assets_pipeline"],
    match: [""],
  },
  {
    id: "t0:audio_effect_names",
    kind: "action",
    tier: "T0",
    via: "gd_audio (bus_effect add/remove/set_enabled)",
    pages: ["tutorials/audio/audio_effects", "tutorials/audio/audio_buses"],
    match: [""],
  },
  {
    id: "t3:project_manager_page",
    kind: "action",
    tier: "T3",
    via: "gd_editor_ui; the project manager is a separate editor mode with no semantic surface",
    pages: ["tutorials/editor/project_manager", "tutorials/editor/using_the_android_editor", "tutorials/editor/using_the_web_editor", "tutorials/editor/using_the_xr_editor", "tutorials/editor/managing_editor_features", "tutorials/editor/customizing_editor", "tutorials/editor/external_editor", "tutorials/editor/game_embedding", "tutorials/editor/index"],
    match: [""],
  },
  {
    id: "t0:command_line_page",
    kind: "action",
    tier: "T0",
    via: "gd_editor_launch / gd_play / gd_export_project drive the same operations the CLI does",
    pages: ["tutorials/editor/command_line_tutorial"],
    match: [""],
  },
  {
    // The page-wide backstop, kept so nothing on tutorials/i18n falls through
    // unclassified. Retiered in phase 25: it was T2 on the claim that what
    // reached this point was "the POT half and the text-shaping prose", and
    // reading the headings it actually won showed neither. The POT half is
    // taken by t2:gettext above, and what fell here was the area index, the
    // page title of the games tutorial, and "Making controls resizable" --
    // anchors and size flags on a Control. A backstop cannot claim T0, because
    // it does not know what it is holding, but T1 is what the residue is.
    id: "t1:i18n_page",
    kind: "action",
    tier: "T1",
    via: "the residue on these pages is Control properties and TranslationServer calls, reached by gd_scene_node_set_property and gd_node_call; the registration verbs above take the rest",
    pages: ["tutorials/i18n"],
    match: [""],
  },
  {
    // The static-call cluster, and the reason phase 19 exists. FileAccess and
    // DirAccess were always RefCounted, so gd_object could build one; what was
    // missing is that open() is static, so the instance a handle held was never
    // an open file. class:<Class> closes that, and the same door opens the
    // other static factories this page turns on: Image.load_from_file,
    // AudioStreamOggVorbis/MP3.load_from_file, and JSON.stringify, each
    // confirmed static in 4.7 rather than assumed.
    id: "t1:io_static_factory",
    kind: "action",
    tier: "T1",
    via: "gd_node_call / gd_scene_node_call with target: class:<Class> for a static method -- FileAccess.open and DirAccess.open (phase 19 acceptance), Image.load_from_file, AudioStream*.load_from_file, JSON.stringify -- with capture naming the object that comes back",
    pages: ["tutorials/io"],
    match: [
      "accessing persistent user data",
      "images",
      "audio/video files",
      "serializing",
    ],
  },
  {
    // Reachable since phase 16, and the page-wide rule went on calling it
    // unreachable for three phases. Both pairs are RefCounted and both
    // construct through gd_scene_object create, checked rather than inferred.
    id: "t1:io_object_handle",
    kind: "action",
    tier: "T1",
    via: "gd_object / gd_scene_object create builds ZIPReader, ZIPPacker, GLTFDocument, and GLTFState, and gd_node_call drives them from the handle",
    pages: ["tutorials/io"],
    match: ["3d scenes", "zip archives"],
  },
  {
    // Reachable since phase 10. globalize_path is an instance method on the
    // ProjectSettings singleton, not a static one, and answers today: it was
    // never behind the gap the old rule named.
    id: "t1:io_path_query",
    kind: "action",
    tier: "T1",
    via: "gd_node_call / gd_scene_node_call with target: singleton:ProjectSettings for globalize_path and localize_path, and singleton:OS for get_data_dir, get_config_dir, and get_cache_dir",
    pages: ["tutorials/io"],
    match: ["converting paths to absolute", "editor data paths"],
  },
  {
    // Groups are how the page picks what to save, and both bridges search by
    // group already.
    id: "t1:io_persist_group",
    kind: "action",
    tier: "T1",
    via: "gd_node_query / gd_scene_node_query find the nodes in a group, and gd_wiring adds a persistent one",
    pages: ["tutorials/io"],
    match: ["identify persistent objects"],
  },
  {
    // What is left on tutorials/io once the actions above are taken: the two
    // page titles that introduce res:// and user://, the separator prose, and
    // the area index. None of them is an action, and grading them as one put
    // prose in the denominator.
    id: "concept:io_paths",
    kind: "concept",
    tier: "T0",
    via: "path notation and area index prose, not actions",
    pages: ["tutorials/io"],
    match: [""],
  },
  {
    id: "t5:xr_residue",
    kind: "action",
    tier: "T5",
    via: "no tool; requires XR hardware and a runtime the bridge cannot simulate",
    pages: ["tutorials/xr"],
    match: [""],
  },
  {
    id: "t1:mesh_authoring",
    kind: "action",
    tier: "T1",
    via: "gd_resource_call reaches mesh and surface construction, and SurfaceTool has had an object handle since phase 16",
    match: ["what a mesh is", "surface", "meshdatatool", "immediatemesh", "decal", "fog volume", "volumetric fog", "occluder", "label3d", "textmesh", "3d text", "optimizing pixels drawn"],
  },
  {
    id: "concept:area_index",
    kind: "concept",
    tier: "T0",
    via: "area index page, not an action",
    pages: ["tutorials/networking/index"],
    match: [""],
  },
  {
    id: "t1:residue_property",
    kind: "action",
    tier: "T1",
    via: "gd_scene_node_set_property / gd_node_set_property on the node the section configures",
    match: [
      "physics",
      "navigation",
      "rendering",
      "audio",
      "input",
      "animation",
      "drawing",
      "selection",
      "sizing",
      "focus",
      "notification",
      "control",
      "video",
      "renderer",
      "environment",
      "compositor",
      "optimization",
      "performance",
      "gravity",
      "overlap",
      "bounc",
      "margin",
      "impulse",
      "contact",
      "kinematic",
      "rigid body",
      "look at",
      "move_and_slide",
      "thread safety",
      "memory usage",
      "face index",
      "display",
      "srgb",
      "linear",
      "hardware",
      "target surface",
      "source mesh",
      "skeleton",
      "transition",
      "sprite",
      "message",
      "button",
      "label",
      "sound",
      "scene",
      "step by step",
      "finishing up",
      "leaving the screen",
      "tools",
      "updating",
      "images",
      "internationalization",
      "games and",
      "beyond controls",
      "ui ",
      "user interface",
      "where to go",
      "best practices",
      "path",
      "exporting",
      "reloading",
      "lsp",
      "plugins",
      "permissions",
      "browser",
      "devices",
      "linux",
      "android",
      "web",
      "controller",
      "gamepad",
      "joystick",
      "dead zone",
      "echo",
      "mobile",
      "certificate",
      "webrtc",
      "tls",
    ],
  },
];

/**
 * Phase 14's corrective pass.
 *
 * Five clusters here were written in `a46ec0c` and never revisited, so they
 * still described the surface as it stood before phases 11 and 12 shipped
 * `gd_scene_node_call`, `gd_resource_call`, and `gd_resource_get_property`.
 * `t2:theme` said a theme could be written blind and not read back; `t2:bake`
 * said only eval reached baking. Both were false when they were read, which is
 * exactly the rot this file's header warns hand-written tables drift into.
 * `t2:shader_author` was worse than stale: a page-wide catch-all with
 * `match: [""]` that graded all 101 headings on every shaders page as actions
 * with not one concept among them, including 41 headings of prose about
 * formatting and about porting GLSL.
 *
 * The criterion applied, stated once so each rule below can be checked against
 * it rather than taken on trust:
 *
 * - The action is a method or property on a resource or node the target grammar
 *   can name -> T1. Verified against the 4.7 reference rather than assumed:
 *   `Theme.set_color`/`set_stylebox`/`set_type_variation`, `TileSet.add_source`/
 *   `add_terrain_set`/`add_pattern`, `TileSetAtlasSource.create_tile`,
 *   `Animation.add_track`/`track_insert_key`/`bezier_track_insert_key`,
 *   `AnimationNodeBlendTree.add_node`, `VisualShader.add_node`/`connect_nodes`,
 *   and `VoxelGI.bake` all exist and are reachable through `gd_resource_call`,
 *   `gd_node_call`, or the property tools.
 * - The action is an editor button or panel with no scriptable equivalent -> T3.
 *   Also verified: `LightmapGI` has zero methods in the reference, and
 *   `OccluderInstance3D` has only `get_bake_mask_value`/`set_bake_mask_value`,
 *   so "Bake Lightmaps" and "Bake occluders" really are buttons rather than
 *   tools nobody got round to writing.
 * - The heading explains a language or a style rather than instructing anyone to
 *   do something -> concept, and out of the denominator.
 * - The action needs an object nothing can name -> stays T2, and names it.
 *
 * Deliberately not claimed: nothing here becomes T0 via `gd_shader_validate`.
 * The shader tutorials contain no "check that it compiles" heading to claim, and
 * matching one anyway so the new tool showed up in this half would be the same
 * dishonesty the pass exists to correct. Its coverage is in the class reference
 * and in the section 8 table, where it is real.
 */
const PHASE14_RULES: SectionRule[] = [
  {
    id: "concept:shader_style",
    kind: "concept",
    tier: "T0",
    via: "formatting and naming conventions for shader source, not an engine action",
    pages: ["tutorials/shaders/shaders_style_guide"],
    match: [""],
  },
  {
    id: "concept:glsl_translation",
    kind: "concept",
    tier: "T0",
    via: "a language-difference reference for porting GLSL and Shadertoy code, not an engine action",
    pages: ["tutorials/shaders/converting_glsl_to_godot_shaders"],
    match: [""],
  },
  {
    id: "concept:shaders_index",
    kind: "concept",
    tier: "T0",
    via: "area index page, not an action",
    pages: ["tutorials/shaders/index"],
    match: [""],
  },
  {
    id: "concept:theme_area_index",
    kind: "concept",
    tier: "T0",
    via: "index entry naming the area, not an action",
    match: ["gui skinning and themes"],
  },
  {
    id: "t3:shader_editor_window",
    kind: "action",
    tier: "T3",
    via: "gd_editor_ui; an editor window layout, with no resource behind it",
    match: ["splitting the script or shader editor"],
  },
  {
    id: "t3:visual_shader_editor",
    kind: "action",
    tier: "T3",
    via: "gd_editor_ui; the graph editor's own interface, as distinct from the VisualShader resource it edits",
    pages: ["tutorials/shaders/visual_shaders"],
    match: ["using the visual shader editor", "visual shader node interface"],
  },
  {
    // Split in phase 18, on a measurement rather than on the inference that
    // phase 16 closed the page. Obtaining the device is reachable: it arrives
    // as the return value of a RenderingServer call and capture takes a handle
    // on it. Everything built on the device is not, for the reason the page
    // rule below now gives.
    id: "t1:local_rendering_device",
    kind: "action",
    tier: "T1",
    via: "gd_node_call / gd_scene_node_call on singleton:RenderingServer with capture: true holds the returned RenderingDevice as an object handle; the engine answers null unless the renderer is RenderingDevice-based (docs/api-gaps.md)",
    pages: ["tutorials/shaders/compute_shaders"],
    match: ["create a local renderingdevice"],
  },
  {
    // The buffer half of the page, which the phase 19 RID form earned and the
    // phase 18 runner now measures: storage_buffer_create hands back a tagged
    // RID, buffer_get_data spends it and reads the bytes, and free_rid spends
    // it again.
    id: "t1:compute_buffer",
    kind: "action",
    tier: "T1",
    via: "gd_scene_node_call on the captured RenderingDevice handle: storage_buffer_create returns {__type:RID}, buffer_get_data and free_rid take one back (phase 18 acceptance); the phase 20 acceptance supplies the input data as a tagged PackedByteArray, which is the half phase 18 left empty",
    pages: ["tutorials/shaders/compute_shaders"],
    match: ["provide input data", "retrieving results", "freeing memory"],
  },
  {
    // The rest of the page, on the same terms as the two rules above: graded on
    // what a runner reaches. Phase 20 ran the whole workflow, so the two doubts
    // this rule used to name are both measured. The SPIR-V chain compiles the
    // page's own doubling shader, and the engine converts the untyped array an
    // args list builds into the typed Array[RDUniform] it declares.
    id: "t1:compute_shader",
    kind: "action",
    tier: "T1",
    via: "gd_scene_object create on RDShaderSource and RDUniform plus gd_scene_node_call on the captured device: shader_compile_spirv_from_source, shader_create_from_spirv, uniform_set_create, compute_pipeline_create, the compute list, submit and sync; the phase 20 acceptance reads the shader's own doubled output back out of the buffer",
    pages: ["tutorials/shaders/compute_shaders"],
    match: [""],
  },
  {
    id: "t1:visual_shader_graph",
    kind: "action",
    tier: "T1",
    via: "gd_resource_create plus gd_resource_call on VisualShader (add_node, connect_nodes, set_mode)",
    pages: ["tutorials/shaders/visual_shaders"],
    match: [""],
  },
  {
    id: "t1:shader_source",
    kind: "action",
    tier: "T1",
    via: "gd_resource_create plus gd_resource_set_property on Shader.code, read back with gd_resource_get_property; gd_shader_validate then compiles it and returns line-numbered diagnostics",
    pages: ["tutorials/shaders"],
    match: [""],
  },
  {
    id: "t1:shader_source_elsewhere",
    kind: "action",
    tier: "T1",
    via: "gd_resource_set_property on Shader.code, with gd_resource_call on Image for the blit operations",
    match: ["custom fogvolume shader", "writing the custom shader", "blitting", "blit shaders"],
  },
  {
    id: "t3:theme_editor",
    kind: "action",
    tier: "T3",
    via: "gd_editor_ui; the theme editor's preview and item-management panels, as distinct from the Theme resource they edit",
    pages: ["tutorials/ui/gui_using_theme_editor"],
    match: ["using the theme editor", "theme previews", "manage and import items"],
  },
  {
    id: "t1:theme_resource",
    kind: "action",
    tier: "T1",
    via: "gd_resource_create plus gd_resource_call on Theme (set_color, set_stylebox, set_theme_item, set_type_variation), and gd_resource_get_property to read it back",
    match: ["theme", "stylebox", "ui theme", "customizing a control", "customizing a project", "beyond controls"],
  },
  {
    id: "t3:lightmap_bake_button",
    kind: "action",
    tier: "T3",
    via: "gd_editor_ui; LightmapGI has no methods at all in the 4.7 reference, so Bake Lightmaps is a plugin toolbar button with no scriptable equivalent",
    pages: ["tutorials/3d/global_illumination/using_lightmap_gi"],
    match: ["baking", "unwrap from within godot"],
  },
  {
    id: "t3:occluder_bake_button",
    kind: "action",
    tier: "T3",
    via: "gd_editor_ui; OccluderInstance3D exposes only its bake mask accessors, so baking occluders and previewing the result are editor actions",
    pages: ["tutorials/3d/occlusion_culling"],
    match: ["automatically baking occluders", "previewing occlusion culling"],
  },
  {
    id: "t1:gi_configuration",
    kind: "action",
    tier: "T1",
    via: "gd_scene_node_set_property and gd_node_call on the GI nodes; VoxelGI.bake is a method, and SDFGI, reflection probe, occlusion and lightmap quality settings are node and environment properties",
    match: ["lightmap", "bake", "baking", "occlusion culling", "occludee", "voxelgi", "voxel gi", "sdfgi", "reflection probe", "global illumination"],
  },
  {
    // Not T0, and the distinction is the point. gd_scene_tilemap pattern_get
    // and pattern_set cover the TileMapLayer half of this heading -- make a
    // pattern from a selection, paste one somewhere else -- but the heading's
    // actual subject is saving patterns into the TileSet's Patterns tab, which
    // is TileSet.add_pattern and belongs to gd_resource_call. Claiming T0 on
    // the strength of covering one half is exactly what this audit exists to
    // catch.
    id: "t1:tilemap_patterns",
    kind: "action",
    tier: "T1",
    via: "gd_resource_call on TileSet (add_pattern, get_pattern) to persist one; gd_scene_tilemap pattern_get / pattern_set to make and place one",
    pages: ["tutorials/2d/using_tilemaps"],
    match: ["patterns"],
  },
  {
    id: "t1:tileset_authoring",
    kind: "action",
    tier: "T1",
    via: "gd_resource_call on TileSet (add_source, add_terrain_set, add_terrain, add_pattern, add_physics_layer) and on TileSetAtlasSource (create_tile, create_alternative_tile)",
    match: [
      "tileset",
      "terrain set",
      "tile source",
      "atlas",
      "physics layer",
      "custom data layer",
      "premade tile placements",
      "patterns",
      "tilesheet",
      "collection of scenes",
      "alternative tiles",
      "assigning properties to multiple tiles",
    ],
  },
  {
    id: "t3:animation_editor_panel",
    kind: "action",
    tier: "T3",
    via: "gd_editor_ui; the animation editor's own timeline, as distinct from the Animation resource it edits",
    match: ["using the animation editor"],
  },
  {
    id: "t1:animation_authoring",
    kind: "action",
    tier: "T1",
    via: "gd_resource_call on Animation (add_track, track_insert_key, bezier_track_insert_key, audio_track_insert_key) and on AnimationNodeBlendTree (add_node, connect_node); gd_animation itself still creates value tracks only, a convenience gap rather than a capability gap (docs/api-gaps.md)",
    match: [
      "animation track",
      "track type",
      "bezier curve track",
      "call method track",
      "blend shape",
      "audio playback track",
      "animation playback track",
      "property track",
      "animation editor",
      "keyframe",
      "root motion",
      "blendspace",
      "blend tree",
      "oneshot",
      "timeseek",
      "timescale",
      "animationtree",
      "state machine",
      "statemachine",
      "advance condition",
    ],
  },
];

export const SECTION_RULES: SectionRule[] = [
  ...CONCEPT_RULES,
  ...EXTERNAL_RULES,
  ...PHASE24_RULES,
  ...T0_RULES,
  ...T5_RULES,
  ...T3_RULES,
  ...PHASE14_RULES,
  ...PHASE25_RULES,
  ...T2_RULES,
  ...T1_RULES,
  ...RESIDUE_RULES,
];
