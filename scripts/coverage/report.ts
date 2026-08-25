// Renders docs/coverage-matrix.md and docs/coverage-matrix.json from the audit.
//
// Deterministic by construction: no timestamps, no ordering that depends on
// iteration order of a hash, so re-running with the same docs and the same tool
// surface produces a byte-identical file and a diff means something changed.

import fs from "node:fs";
import path from "node:path";

import { runAudit, staleClaims, staleSectionRules, summarise, TIER_LABEL, type AuditResult, type MemberVerdict, type SectionVerdict, type Tier } from "./audit.ts";
import { resolveDocsRoot } from "./docs-root.ts";
import { EXCLUDED_AREAS } from "./section-rules.ts";
import { capabilityIds } from "./extract-tools.ts";

const TIERS: Tier[] = ["T0", "T1", "T2", "T3", "T4", "T5"];

function pct(part: number, total: number): string {
  return total === 0 ? "0.0%" : `${((part / total) * 100).toFixed(1)}%`;
}

function countBy<T>(items: T[], key: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return counts;
}

function tierRow(label: string, items: Array<{ tier?: Tier; best?: Tier }>, pick: (item: never) => Tier): string {
  const counts = countBy(items as never[], pick);
  const total = items.length;
  const cells = TIERS.map((tier) => {
    const n = counts.get(tier) ?? 0;
    return n === 0 ? "-" : `${n} (${pct(n, total)})`;
  });
  return `| ${label} | ${cells.join(" | ")} | ${total} |`;
}

function memberTable(members: MemberVerdict[]): string {
  const head = `| Surface | ${TIERS.map((tier) => `${tier}`).join(" | ")} | total |\n|---|${TIERS.map(() => "---").join("|")}|---|`;
  const rows = [
    tierRow("Best of both bridges", members, (member: MemberVerdict) => member.best),
    tierRow("Runtime bridge", members, (member: MemberVerdict) => member.runtime.tier),
    tierRow("Editor bridge", members, (member: MemberVerdict) => member.editor.tier),
  ];
  return `${head}\n${rows.join("\n")}`;
}

function classKindTable(members: MemberVerdict[]): string {
  const kinds = [...new Set(members.map((member) => member.classKind))].sort();
  const lines = kinds.map((kind) => {
    const subset = members.filter((member) => member.classKind === kind);
    return tierRow(kind, subset, (member: MemberVerdict) => member.best);
  });
  const head = `| Class kind | ${TIERS.join(" | ")} | total |\n|---|${TIERS.map(() => "---").join("|")}|---|`;
  return `${head}\n${lines.join("\n")}`;
}

function areaTable(sections: SectionVerdict[]): string {
  const actions = sections.filter((section) => section.kind === "action");
  const areas = [...new Set(actions.map((section) => section.area))].sort();
  const head = `| Docs area | ${TIERS.join(" | ")} | actions | concepts |\n|---|${TIERS.map(() => "---").join("|")}|---|---|`;
  const rows = areas.map((area) => {
    const subset = actions.filter((section) => section.area === area);
    const concepts = sections.filter((section) => section.area === area && section.kind === "concept").length;
    const counts = countBy(subset, (section) => section.tier);
    const cells = TIERS.map((tier) => {
      const n = counts.get(tier) ?? 0;
      return n === 0 ? "-" : String(n);
    });
    return `| ${area} | ${cells.join(" | ")} | ${subset.length} | ${concepts} |`;
  });
  return `${head}\n${rows.join("\n")}`;
}

/** The distinct reasons a section was graded T2 or worse, largest first. */
function gapClusters(sections: SectionVerdict[]): string {
  const gaps = sections.filter((section) => section.kind === "action" && ["T2", "T3", "T4", "T5"].includes(section.tier));
  const byVia = new Map<string, { tier: Tier; count: number; pages: Set<string> }>();
  for (const section of gaps) {
    const entry = byVia.get(section.via) ?? { tier: section.tier, count: 0, pages: new Set<string>() };
    entry.count += 1;
    entry.pages.add(section.page);
    byVia.set(section.via, entry);
  }
  const rows = [...byVia.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .map(([via, entry]) => `| ${entry.tier} | ${entry.count} | ${entry.pages.size} | ${via} |`);
  return `| Tier | Headings | Pages | Why nothing semantic reaches it |\n|---|---|---|---|\n${rows.join("\n")}`;
}

function topGapClasses(members: MemberVerdict[]): string {
  const gaps = members.filter((member) => member.best !== "T0" && member.best !== "T1" && !member.deprecated);
  // Keyed by an object rather than a joined string: a delimiter that cannot
  // appear in a class name is either fragile or unprintable, and an earlier
  // version reached for a NUL, which made this source file read as binary.
  const byClass = new Map<string, { kind: string; count: number }>();
  for (const member of gaps) {
    const entry = byClass.get(member.class) ?? { kind: member.classKind, count: 0 };
    entry.count += 1;
    byClass.set(member.class, entry);
  }
  const rows = [...byClass.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, 30)
    .map(([name, entry]) => `| \`${name}\` | ${entry.kind} | ${entry.count} |`);
  // The best-of-both row reaching zero is the intended end state, and an empty
  // table with a header reads as a rendering failure rather than as a result.
  if (rows.length === 0) {
    return "No class has a member the best of the two bridges cannot reach semantically, so this ranking is empty.";
  }
  const header = "| Class | Kind | Members with no semantic path |\n|---|---|---|\n";
  return header + rows.join("\n");
}

export function render(result: AuditResult): string {
  const summary = summarise(result);
  const members = result.members;
  const sections = result.sections;
  const actions = sections.filter((section) => section.kind === "action");
  const gated = result.tools.maximal
    .filter((tool) => !result.tools.defaultNames.includes(tool.name))
    .map((tool) => `\`${tool.name}\``)
    .sort();

  const t2plus = members.filter((member) => !["T0", "T1"].includes(member.best));
  const actionGaps = actions.filter((section) => !["T0", "T1"].includes(section.tier));

  return `# Coverage matrix: Godot ${summary.docsVersion} documentation vs. the Conduit MCP surface

Generated by \`bun run coverage\` from \`scripts/coverage/\`. Do not edit by hand;
edit the extractors, \`coverage-map.ts\`, or \`section-rules.ts\` and regenerate.

Measured against the Godot **${summary.docsVersion}** documentation, which matches the engine this
repository targets (gdext 0.5.5 / Godot 4.7.1, \`docs/api-gaps.md\`). A coverage
claim against a different engine version would not mean anything, so the version
is part of the result.

## What this measures

Whitepaper section 4.1 sets the bar: *"For every action a developer takes in the
editor or the running game, there should be a tool that performs the equivalent
action through the engine's own API."* This document measures the shipped tool
surface against that sentence, using the engine's own documentation as the list
of actions.

A yes/no reading would be useless, because \`gd_game_eval\` runs arbitrary GDScript
and therefore reaches everything. Reachability is graded instead:

| Tier | Meaning | Counts as a gap? |
|---|---|---|
| **T0** | A dedicated tool performs the action | no |
| **T1** | A generic reflection tool reaches it (\`gd_node_call\`, \`gd_node_set_property\`, \`gd_scene_node_set_property\`, \`gd_resource_set_property\`, \`gd_signal\`, \`gd_scene_signal\`) | no |
| **T2** | Only evaluation reaches it (\`gd_game_eval\`, \`gd_editor_eval\`) | **yes** |
| **T3** | Only tier-2 editor control-tree driving reaches it (\`gd_editor_ui\`) | **yes** |
| **T4** | Only pixels reach it (\`gd_editor_pixel_*\`) | **yes** |
| **T5** | Nothing reaches it | **yes, worst** |

**T2 and worse are gaps even though they are possible.** That is the judgment
this whole document rests on, so it is stated plainly rather than buried: section
4.1 asks for an equivalent action *through the engine's API*, not for arbitrary
code that happens to produce the effect. An agent that must write GDScript to set
an import option is not using a tool, it is bypassing the absence of one.

Two further points sharpen T2. First, \`gd_editor_eval\` is **off by default** and
must be enabled with \`--enable-editor-eval\`, so an edit-time T2 is unreachable in
a default deployment, not merely inelegant. Second, \`--disable-eval\` drops both
evals, and a deployment that takes that option loses every T2 capability outright.

## The surface being measured

| | count |
|---|---|
| Tools registered, all flags on | ${summary.tools.maximal} |
| Tools registered, default flags | ${summary.tools.default} |
| Distinct capabilities, counting \`(tool, op)\` pairs | ${summary.tools.capabilities} |
| Off unless explicitly enabled | ${gated.join(", ")} |

\`gd_debug\` alone carries nine ops, so tool count understates the surface; the
capability count is the honest denominator, and it is what section 7.1's
consolidation discipline is spending its budget on.

## Exclusions, stated rather than applied silently

Excluded from the class reference:

- **Variant built-in types** (${summary.classes.byKind.builtin ?? 0} pages with no \`Inherits:\` line: \`Vector2\`,
  \`Transform3D\`, \`Color\`, \`AABB\`, and friends). These are values, not engine
  actions. Their wire coverage is a separate, already-recorded concern
  (\`docs/api-gaps.md\`, tagged Variant conversion).
- **\`@GlobalScope\` and \`@GDScript\`** (${summary.classes.byKind.global ?? 0} pages): language surface, not engine objects.
- **Constants, enums, operators, constructors, theme items, and virtual
  (\`_\`-prefixed) methods.** Constants are values; virtuals are for the project to
  override, not for an agent to call.

Excluded from the tutorial sweep, by area and reason:

${Object.entries(EXCLUDED_AREAS)
  .sort()
  .map(([area, reason]) => `- \`${area}\` -- ${reason}`)
  .join("\n")}

Within the areas that remain, a heading is classified as an **action** or a
**concept**. "Adding a camera" is an action; "Why use HTTP?" is prose that
explains rather than instructs, and grading it would inflate both numerator and
denominator. ${summary.sections.concepts} of ${summary.sections.inScope} in-scope headings are concepts.

## Result: the class reference

${summary.classes.total} class pages yield ${members.length} actionable members
(${summary.members.byKind.method ?? 0} methods, ${summary.members.byKind.property ?? 0} properties, ${summary.members.byKind.signal ?? 0} signals) after exclusions.

${memberTable(members)}

**${pct(t2plus.length, members.length)} of the documented engine API has no semantic path.** The
editor bridge is now the better of the two (${pct(members.filter((m) => m.editor.tier === "T2").length, members.length)} at T2 versus ${pct(members.filter((m) => m.runtime.tier === "T2").length, members.length)}),
having been the worse before the target grammar and \`gd_scene_node_call\`
landed: the resource verbs are edit-time only, so a resource is reachable there
and not in a running game. See the findings below.

By class kind:

${classKindTable(members)}

The \`node\` row is the shape the design intends: a node is addressable, so its
members are reachable generically. Every other row is a class of object the tool
surface cannot name.

## Result: the tutorials

${new Set(sections.map((section) => section.page)).size} pages across ${new Set(sections.map((section) => section.area)).size} areas, swept exhaustively at heading level:
${summary.sections.total} headings, ${summary.sections.excluded} in excluded areas, ${summary.sections.concepts} conceptual, leaving
**${actions.length} discrete actions**, of which **${actionGaps.length} (${pct(actionGaps.length, actions.length)}) are T2 or worse**.

${areaTable(sections)}

## Why the remaining gaps exist

Five missing *generic verbs* accounted for the whole class-reference gap. All
five are now closed, and what remains is a stated grading rather than a missing
verb.

### Closed: singleton targeting

Every generic tool now takes an optional \`target\` accepting \`singleton:<Class>\`
alongside a node path, parsed in one place (\`bridge/src/handlers/target.rs\`) and
resolved through \`Engine::get_singleton\`. \`gd_node_call\`,
\`gd_node_get_property\`, \`gd_node_set_property\`, \`gd_node_get_info\`,
\`gd_scene_node_call\`, \`gd_scene_node_get_property\`, and
\`gd_scene_node_set_property\` all share it. \`node_path\` still works unchanged, so
the grammar is additive and no existing call had to move. All singleton classes
are now T1.

A singleton property write is applied directly and reports \`undoable: false\`:
engine-global state does not belong on the edited scene's undo history, where
\`gd_undo\` would otherwise claim to revert something the history never owned.

### Closed: the edit-time method call

\`gd_scene_node_call\` gives edit time the counterpart of \`gd_node_call\`, so
\`TileMapLayer.set_cell\` and \`NavigationRegion3D.bake_navigation_mesh\` are
drivable on the edited scene without \`gd_editor_eval\`.

It is deliberately **not** undo-wrapped: an arbitrary method call has no
inverse, so an \`add_do_method\` entry with no meaningful undo half would let
\`gd_undo\` report success while restoring nothing. The response carries
\`undoable: false\` and the caller saves the scene itself. This follows the
argument \`bridge/src/handlers/editor/resource.rs\` already makes for resources --
a misreporting undo is worse than no undo.

### Closed: resource read and call

\`gd_resource_get_property\` (with an \`op: list\` that enumerates property names)
and \`gd_resource_call\` complete a surface that could previously only be written.

**Edit time only.** Both load and save through a \`res://\` path, so they belong to
the editor bridge; a resource held by a node in a *running* game still has no
handle. That is why the class-kind table below shows resources near-fully T1
while the runtime row stays far worse than the editor row -- the headline tier is
the better of the two bridges, and for resources only one bridge reaches them.

### Closed: non-node engine objects have handles

The fourth verb, and the one that needed a different mechanism. 3732 members
across 295 \`Object\`-derived classes that are neither nodes, singletons, nor
resources -- \`PhysicsDirectSpaceState3D\`, \`SurfaceTool\`, \`MeshDataTool\`,
\`EditorSelection\`, \`RegEx\`, \`Semaphore\` -- had no stable name the way a node
path or a class name does, so nothing in the surface could hold one across two
tool calls. That is why \`gd_physics\` wraps space-state queries as dedicated ops
rather than exposing the object.

A handle is that name. \`bridge/src/handles.rs\` holds a live object per bridge
process and \`object:<n>\` joins \`singleton:<Class>\` in the target grammar, so the
same seven generic tools reach it. Two ways to get one: \`gd_object\` /
\`gd_scene_object\` \`create\` builds a \`RefCounted\` class by name, and
\`capture: true\` on the call and property-read verbs takes one on the value that
came back. Two ways to spend one: as \`target\`, or as
\`{"__type":"Object","handle":"object:<n>"}\` in an argument or a property value,
which is what makes \`PhysicsDirectSpaceState3D.intersect_ray(params)\` reachable
without eval.

Three limits are worth naming here rather than only in \`docs/api-gaps.md\`.
\`create\` refuses non-\`RefCounted\` classes, so those are captured rather than
constructed. Capture is top-level only: an object nested in a returned array or
dictionary still stringifies. And a handle dies with its process, which is what
makes the table per bridge and the tool two tools.

After the regrade, the object-kind row held only its 83 signals at T2, and
phase 17 closed those too (below).

**Resources at runtime are still graded T2**, signals included, and the grading
is deliberate.
A handle reaches a runtime resource when some call hands one out -- \`World3D\`
through \`get_world_3d\` is the motivating case, and the phase 16 runner proves
it -- but that is conditional on such a call existing, and grading 3475 members
T1 on a conditional would move the runtime row by thousands on a claim the
acceptance does not make.

### Closed: a signal on anything the grammar names

The fifth verb, and the last one. \`gd_signal\` and \`gd_scene_signal\` were the
only generic tools that never learned the \`target\` grammar: both resolved
\`node_path\` through a scene tree, so a signal on a singleton, on a handle-held
object, or on a resource was reachable only by writing GDScript. That is 140
members -- 83 on object-kind classes, 31 on singletons, 26 on resources -- and
after phase 16 it was the entire non-node T2 remainder of the class reference.

Both tools now take \`target\` for the emitter and \`receiver\` for the connection
destination, in the same grammar, with \`node_path\` and \`target_path\` kept as
the node-path aliases. \`gd_scene_signal\` also gained the two ops it lacked,
\`emit\` and \`await\`, so both bridges answer the same op set; a \`list\`-only
surface would have been a weak claim to have reached a signal at all.

\`await\` needed a new mechanism rather than a new argument. It used to generate
\`return await Signal(get_node(path), signal)\` and hand it to the evaluation
runner, which limited it to node paths by construction and ran the eval
machinery even under \`--disable-eval\`. It is now a native connection whose
\`PendingOp\` settles when the signal fires, and it reports every argument the
signal carried rather than only the first.

Two limits are worth stating here. A persisted connection still needs both ends
inside the edited scene, because it serializes both: a singleton at either end
connects live and reports \`persisted: false, undoable: false\`, for the reason
\`gd_scene_node_call\` gives.
And runtime resource signals stay T2 with the rest of the runtime resource row,
for the reason given above -- the editor row is what carries them.

### Closed: a static method, and a correction to the grading above

The five verbs all act on an instance, and the tables above assume every member
is reached that way: an \`object\`-kind class grades T1 \`via gd_node_call
(target: object:...)\`, whatever the member is. For a static method that was not
achievable. \`FileAccess.open\` is the case that shows it -- the handle the via
names could only be obtained by calling \`open\`, which is the method being
graded. The tier was right and the reason was circular.

\`class:<Class>\` is the fourth target scheme and it makes the grading true.
\`ClassDb::class_call_static\` is the door, the two call tools branch on it before
resolving anything, and \`capture\` on the result is what turns a static factory
into an \`object:<n>\` the next call can name. No number in the class-reference
tables moves, because none was ever wrong; what moves is that the via now
describes something a caller can actually do.

One inaccuracy is left rather than hidden: the per-member via strings still say
\`target: object:...\` for static methods, because the documentation extractor
carries no staticness flag and adding one is a change to
\`extract-docs.ts\` rather than to a rule. \`gd_classdb methods\` reports
\`static\` per method from the live ClassDB, which is where a caller should look.

### Closed: an RID crosses the wire

Not a target scheme -- an RID names nothing the grammar could resolve -- but the
same class of gap: a value the wire could not carry. \`variant_json.rs\` had no
RID case, so a server handed one back as the display string \`RID(...)\` and no
later call could spend it. It is now tagged in both directions, with the id as a
decimal string because an RID is 64-bit and \`JSON.parse\` rounds above 2^53.

This is what the physics and rendering servers were missing. \`gd_physics\`
wraps the world gravity read as a dedicated op precisely because the space RID
could not be named; the phase 19 acceptance now reaches the same number
generically and asserts the two agree.

## Capabilities the whitepaper specifies that are not implemented

Section 8 of the whitepaper is the parity target. These items appear there and do
not appear in the shipped surface. They are listed separately from the docs diff
because they are not judgment calls: the design says they exist and they do not.

| Section 8 text | Status |
|---|---|
| "process-mode control" (section 8, observation and debugging) | **Absent** as a dedicated tool; reachable as a node property. |

"Enable or disable editor plugins" and "manage translations" left this table in
phase 15, and with them the last two items section 8 named that no tool
reached. \`gd_editor_plugin\` lists every \`res://addons\` directory holding a
\`plugin.cfg\` and toggles one through \`EditorInterface.set_plugin_enabled\`,
naming it by directory the way the engine does. \`gd_translations\` reads and
writes the four \`internationalization/locale/*\` settings the Localization tab
edits: the registered \`.translation\` list, the per-resource remap table, and
the fallback and test locale. Neither is undo-wrapped, for the reason
\`gd_autoload\` gives -- \`ProjectSettings::save()\` persists \`project.godot\`
synchronously, so the edited scene's history never owned the change.

Extracting strings into a POT template did not ship with it and is not an
oversight. That is \`EditorNode\`'s own \`POTGenerator\`, driven from the
Localization dialog, with no scripted entry point; a tool that managed the
source list for a button nothing can press would look like a capability and not
be one. It is graded accordingly rather than counted.

"Create and read shaders and themes" and "shader creation gets the same
log-derived compile diagnostics" left this table in phase 14, the first through
tools that already existed and the second through a new one. A shader's source
is a resource property, so \`gd_resource_create\` plus
\`gd_resource_set_property\` write it and \`gd_resource_get_property\` reads it
back; \`gd_shader_validate\` then compiles it in a headless subprocess and
returns line-numbered diagnostics. A \`Theme\` is reachable the same way, through
\`gd_resource_call\` on \`set_color\`, \`set_stylebox\`, and
\`set_type_variation\`. Neither is a dedicated theme tool, and the tutorial
tiering says so: those headings are T1, not T0.

"Read and set import settings" left this table in phase 13. \`gd_import_settings\`
ships it, though not literally "through the import plugin surface": it reads and
writes the \`.import\` sidecar through \`ConfigFile\`, because a \`ResourceImporter\`
is one of the objects nothing can name (\`docs/api-gaps.md\`). The difference is
visible only in that an importer cannot be asked for options an asset does not
already carry.

## Ranked gap clusters, tutorials

Every heading graded T2 or worse, grouped by the reason nothing semantic reaches
it, largest first.

${gapClusters(sections)}

## Classes with the most unreachable members

Deprecated members excluded, so this ranks work worth doing rather than work the
engine is retiring.${t2plus.length === 0 ? "" : ` (${members.filter((m) => m.deprecated && !["T0", "T1"].includes(m.best)).length} gap members are deprecated and are excluded here.)`}

${topGapClasses(members)}

## Roadmap

### Done

**Phase 10: singleton targeting.** The \`target\` grammar, shared by every generic
tool on both bridges. *Accepted* by \`bun run phase10\`, which drives
\`OS.get_name()\`, \`ProjectSettings.get_setting\`, and an \`Engine\` property
round-trip with \`--disable-eval\` set, so nothing it proves can be eval in
disguise.

**Phase 11: edit-time method call.** \`gd_scene_node_call\`. *Accepted* by the same
runner: \`TileMapLayer.set_cell\` and \`get_cell_source_id\` on the edited scene with
no eval tool registered. Not undo-wrapped, for the reason given above; the
acceptance asserts \`undoable: false\` rather than asserting an undo that would be
a lie.

**Phase 12: resource read and call.** \`gd_resource_get_property\` and
\`gd_resource_call\`. *Accepted* by the same runner: a \`Curve\` property list, an
\`add_point\` that persists, and a property read with no preceding write.

**Phase 13: import settings.** \`gd_import_settings\`, reading and writing the
\`[params]\` of an asset's \`.import\` sidecar through \`ConfigFile\` and
reimporting afterwards. *Accepted* by \`bun run phase13\`, also with
\`--disable-eval\`: it ingests a texture, flips \`compress/mode\`, and asserts the
artifact under \`.godot/imported/\` changed. Not undo-wrapped -- an \`.import\`
write is a file write, not edited-scene state -- so the response reports
\`undoable: false\`. An option the asset does not already carry is an error
rather than a silent insert, which is sound because the importer writes its full
default set on first import; the runner asserts that property rather than
assuming it (\`docs/api-gaps.md\`).

**Phase 14: shader diagnostics, and a corrected audit.** Predicted as five
authoring tools -- TileSet sources and terrains, theme resources, animation
track types, shader create-and-validate, and lightmap/occlusion baking -- it
shipped as one tool plus a correction, because four of those five were already
reachable and this document had stopped saying so.

\`gd_shader_validate\` is the tool: it compiles a \`.gdshader\` in a short-lived
headless subprocess and returns line-numbered diagnostics, the way
\`gd_script_validate\` does for scripts. *Accepted* by \`bun run phase14\` with
\`--disable-eval\`: a shader with a deliberate error on line 4 comes back
\`valid: false\` naming line 4, and comes back \`valid: true\` once fixed. The
headless part was the open question and the answer was measured rather than
assumed -- Godot's dummy renderer does compile shaders and does report errors,
so no display is needed and the runner belongs in \`ci:phases\`
(\`docs/api-gaps.md\`).

The correction is the larger half. \`Theme.set_color\`, \`TileSet.add_source\`,
\`TileSetAtlasSource.create_tile\`, \`Animation.add_track\`, and \`VoxelGI.bake\`
are all in the 4.7 reference and all reachable through \`gd_resource_call\` and
\`gd_node_call\`, which phases 11 and 12 shipped; the tutorial rules had not been
revisited since before those phases and still called them unreachable. Baking
lightmaps and occluders is the one genuine absence in that list, and it is not a
missing tool: \`LightmapGI\` has no methods at all and \`OccluderInstance3D\` has
only its bake mask accessors, so those are editor buttons and are now graded T3
rather than T2. The shader cluster was a page-wide catch-all that graded 101
headings as unreachable actions, 42 of them prose about formatting and about
porting GLSL. Correcting the rules took tutorial actions graded T2 or worse from
504 to 314 without a single tool being added for them.

**Phase 15: editor plugin and translation management.** The two remaining
section 8 items, and with them the last of that parity target.
\`gd_editor_plugin\` lists, enables, and disables addons under
\`res://addons\`; \`gd_translations\` registers translations, remaps resources
per locale, and sets the fallback and test locale. *Accepted* by
\`bun run phase15\`, also with \`--disable-eval\`: a generated fixture plugin is
enabled and disabled with its own \`_enter_tree\` and \`_exit_tree\` marker
proving it actually loaded rather than merely being flagged, and a CSV imported
to \`.translation\` resources is registered, remapped, and removed, each state
read back out of \`project.godot\`.

Two things were measured rather than assumed. A headless editor does run an
enabled plugin's \`_enter_tree\`, so the runner needs no display and belongs in
\`ci:phases\`; and \`EditorInterface.set_plugin_enabled\` reports nothing, so
the handler reads the flag back to tell a refusal from a success. POT
extraction stayed out for the reason given above (\`docs/api-gaps.md\`).

**Phase 16: object handles.** The fourth generic verb, and the largest single
cluster left: 3732 members across 295 \`Object\`-derived classes that no node
path, class name, or \`res://\` path could name. \`bridge/src/handles.rs\` holds a
live object per bridge process, \`object:<n>\` joins the target grammar, and
\`gd_object\` / \`gd_scene_object\` create, list, and release. A handle is spent as
a \`target\` or as \`{"__type":"Object","handle":"object:<n>"}\` in an argument, so
\`PhysicsDirectSpaceState3D.intersect_ray(params)\` -- the query \`gd_physics\` had
to wrap as a dedicated op -- is now drivable generically. *Accepted* by
\`bun run phase16\`, the editor half with \`--disable-eval\`: a \`ConfigFile\` built
from nothing carries its state across three separate calls and lands on disk, a
\`TileSetAtlasSource\` goes into \`TileSet.add_source\` as an argument and comes
back out through \`capture\`, a constructed ray query runs against a captured
space state in a headless game, and a handle to a node something else freed
answers \`object_not_found\` instead of crashing the bridge.

Four things were measured rather than assumed. A dead handle is a lookup
through \`try_from_instance_id\` and never a dereference, so freeing an object
under a handle is a clean error. The engine answers \`get_class()\` with its
implementation type (\`GodotPhysicsDirectSpaceState3D\`), not the documented
abstract one. Editor selection does survive a headless editor, so the runner
needs no display. And the runner found a bug older than the phase: a typed
array returned by a dynamic call was reported as \`[]\`, because gdext refuses to
convert one into the untyped \`Array<Variant>\` and \`variant_to_json\` swallowed
the refusal (\`docs/api-gaps.md\`).

**Phase 17: signals on any target.** The last generic verb, and the smallest
cluster: 140 signals on singleton-, object-, and resource-kind classes, which
after phase 16 was every class-reference member the best-of-both row still
graded T2. \`gd_signal\` and
\`gd_scene_signal\` take \`target\` for the emitter and \`receiver\` for the
connection destination; \`gd_scene_signal\` gains \`emit\` and \`await\` so both
bridges answer the same op set; and \`await\` stops delegating to the evaluation
runner, connecting a native callable and settling a \`PendingOp\` instead.
*Accepted* by \`bun run phase17\`, the editor half with \`--disable-eval\`: a
captured \`SceneTree\` lists and awaits \`process_frame\`, a \`SceneTreeTimer\` that
exists only as a returned object awaits its \`timeout\`, \`node_added\` delivers its
one argument, \`Input.joy_connection_changed\` connects and disconnects on a
singleton target, a freed emitter answers \`object_not_found\`, and at edit time
\`EditorSelection.selection_changed\` and a resource's \`changed\` both settle with
no eval tool registered.

The acceptance is falsifiable by construction rather than by flag. The
eval-backed \`await\` generated a snippet containing \`get_node(path)\`, so no
target that is not a node path could ever have reached it: every check above on
\`object:<n>\` or \`singleton:<Class>\` fails against the old implementation.

Five things were measured rather than assumed. A custom Rust callable reports no
argument count, which is what lets one implementation connect to signals of
every arity where a \`#[func]\` method cannot. \`ONE_SHOT\` does not cover the
deadline path, so the pending op disconnects explicitly on every settle. A
headless editor's \`_process\` does turn often enough for an edit-time await to
settle. \`Object::connect_ex\` is \`pub(crate)\` in gdext 0.5.5 and
\`connect_flags\` is the public door. And \`Curve.bake_resolution\` does not emit
\`changed\`, so the resource check triggers it with \`emit_changed\` through the
\`res://\` path instead (\`docs/api-gaps.md\`).

**Phase 18: the measurement, and a corrected tutorial sweep.** Phases 15, 16
and 17 changed the grading rules and hand-edited the prose here, but never
re-ran the audit, so every number in this document was three phases stale and
the headline claims of the last two phases were projections. This phase ran it.

The projections held exactly: best-of-both 0 at T2, editor 0, runtime 3460. The
class-reference tables above are now measured rather than replayed, against the
same 4.7 documentation build the phase 14 run used -- 1078 classes and 15390
members both reproduce, so the whole delta is the committed rule changes and
nothing is docs drift.

The tutorial half is where the correction is, and it is the phase 14 shape
again: rules asserting absences that later phases had closed. \`t2:io_page\`
blamed a handle gap that phase 16 shut -- \`FileAccess\` and \`DirAccess\` are
\`RefCounted\`, so \`gd_object\` builds them; what actually blocks them is that
\`open()\` is static and the target grammar names no class for a static call.
\`t5:accessibility\` graded six headings "nothing reaches it" on the strength of
\`AccessibilityServer\` being an untargetable singleton, which stopped being true
in phase 10 -- and reading the six pages shows they never went through
\`AccessibilityServer\` at all. They are \`DisplayServer.tts_*\`, \`OS.execute\`, a
\`StatusIndicator\` node, \`MenuBar.prefer_global_menu\`, and two project
settings: reachable by three separate mechanisms, none of them the one the rule
denied. And \`t2:compute_shader\` claimed a whole page was out of reach "until
phase 16", which had already happened. Tutorial actions graded T2 or worse move
314 to 303, again with no tool added for them.

The compute page split rather than flipping, because the runner only earned one
heading of it. *Accepted* by \`bun run phase18\`, with \`--disable-eval\`:
\`create_local_rendering_device\` on \`singleton:RenderingServer\` captures as a
\`RenderingDevice\` handle and answers \`get_device_name\` on a later call, so
obtaining a device is T1 -- and \`storage_buffer_create\` returns \`RID(...)\` as a
display string that \`buffer_get_data\` then refuses, so the six headings built
on the device stay T2 for the RID gap rather than the handle gap.

Three things were measured rather than assumed. \`--headless\` forces the dummy
rendering driver and answers \`null\` whatever \`--rendering-method\` says, and the
example project ships \`gl_compatibility\`, which has no \`RenderingDevice\`
either -- so this runner needs a display and a \`forward_plus\` engine, and it
stays out of \`ci:phases\` for the reason phase 6 does. A stringified RID fed
back to a method that wants one panics inside gdext's \`Object::call\`, contained
by the dispatcher's \`catch_unwind\` and reported as \`internal_error\` rather than
as a typed error (\`docs/api-gaps.md\`). And the tutorial rules had no equivalent
of \`staleClaims\`, which is why they rotted for two phases without failing
anything; \`staleSectionRules\` is now fatal in the same place, and it found a
dead \`t0:screenshot\` rule on its first run. Both guards live inside a
regeneration, which is the step an LFS-conscious phase skips, so
\`bun run coverage:check\` runs them and the tier summary and writes nothing.

**Phase 19: the static call, the RID, and the typed error.** All three items the
last \`### Next\` named, taken together because they sit on one call path and
each would have made the others worse alone.

\`class:<Class>\` is the fourth target scheme, and the only one that resolves to
no object. \`gd_node_call\` and \`gd_scene_node_call\` branch on it and go through
\`ClassDb::class_call_static\`; every other target-taking tool refuses it with one
shared message pointing at \`gd_classdb\`. An RID is now tagged in both
directions. The typed error is the reason the other two are usable at all: a
scheme that lets a caller name a class and fabricate an RID id creates two new
ways to pass a wrong argument, and both used to reach the client as
\`internal_error: handler panicked\`.

*Accepted* by \`bun run phase19\`, headless on both bridges, the editor half with
\`--disable-eval\`: \`class:FileAccess\` opens a file for writing and \`capture\`
names the \`FileAccess\` it returns, a second open reads back what the handle
wrote, \`class:DirAccess\` makes a directory that \`dir_exists\` then finds, an
instance method named through \`class:\` is refused as one rather than
dispatched, \`PhysicsServer2D.space_create\` hands back a tagged RID that
\`space_set_active\`, \`space_is_active\`, and \`free_rid\` each spend, and a string
where a method wants an RID comes back \`invalid_args\` naming the parameter and
both types. The game half repeats the static call and reads the world's space
RID off a captured \`World2D\`, then cross-checks \`area_get_param\` against
\`gd_physics world_get\`: 980 both ways. Physics is real under \`--headless\` where
rendering is not, so the runner is in \`ci:phases\`.

The phase 18 runner is the second acceptance, extended rather than replaced. Its
RID half asserted a boundary -- a stringified RID, and a call that refuses it --
and both are now false, so it asserts the round trip instead:
\`storage_buffer_create(16)\` returns a tagged RID and \`buffer_get_data\` reads 16
zero bytes back. It stays out of \`ci:phases\` for the reason it always was.

Four things were measured rather than assumed, two of them before any code was
written. \`ClassDB.class_call_static\` really does dispatch \`FileAccess.open\`,
checked through \`singleton:ClassDB\` on the shipped surface, so the scheme was
known to work before it existed; and \`class_get_method_list\` really does include
static methods, which the STATIC precheck depends on -- \`FileAccess.open\`
reports flags 33 against 5 for \`FileAccess.get_as_text\`. gdext exposes no public
accessor for \`CallError\`'s kind, so every dispatch failure maps to
\`invalid_args\`, which is sound because the \`has_method\` precheck above each
call site removes the method-existence kinds. And a fabricated RID id is safe:
the servers look one up in an owner table, so \`space_is_active\` on a made-up id
answers \`false\` rather than dereferencing (\`docs/api-gaps.md\`).

The correction is the same shape as phase 18's. \`docs/api-gaps.md\` recorded that
gdext 0.5.5 exposes no \`try_call\`, and that a typed error therefore needed a
ClassDB signature validator. The generated bindings say otherwise:
\`Object::call\` is \`try_call(...)\` with \`unwrap_or_else(|e| panic!("{e}"))\` after
it, so the panic phase 18 saw *was* the typed error, one line before it was
thrown away. Five call sites swapped, no validator.

The tutorial regrade is the phase 14 and 18 shape a third time. \`t2:io_page\`
blamed 13 headings on the static-call gap, and reading the pages shows three
different mechanisms: the static factories phase 19 closes (with \`Image\`,
\`AudioStream*\`, and \`JSON\` beside \`FileAccess\` and \`DirAccess\`, each confirmed
static rather than assumed), object handles that have worked since phase 16
(\`ZIPReader\`, \`ZIPPacker\`, \`GLTFDocument\`, \`GLTFState\`), and singleton
targeting that has worked since phase 10 (\`ProjectSettings.globalize_path\`,
\`OS.get_data_dir\`) -- all of them run live rather than inferred. Four headings
on that page were prose sitting in the action denominator.
\`t2:renderingdevice\` was stale for the same reason, and the one heading it still
won turns out to be architecture prose that never touched an RID. The compute
page splits rather than flipping, again: the buffer pair is earned, the SPIR-V
chain is not.

**Phase 20: the compute chain, and the typed array at the end of it.** The one
item the last \`### Next\` called clearest, and it turned out to need no code.

Three documents asserted the same gap and none of them rested on a measurement:
\`uniform_set_create\` declares \`Array[RDUniform]\`, an \`args\` list builds an
untyped \`Array\`, and whether the engine accepts one for the other was
undemonstrated. It does. \`TypedArray\`'s constructor assigns element by element,
which is the reverse of the asymmetry phase 16 met on the way out, where gdext's
own \`Array<T>\` refused to become \`Array<Variant>\`. So the wire needs no tagged
array form and no element hint: the \`Object\` handles phase 16 minted are the
elements and the engine does the typing.

*Accepted* by \`bun run phase20\`, with \`--disable-eval\`: the compute-shader page's
own doubling shader, sized to four floats, compiles through \`RDShaderSource\` and
\`shader_compile_spirv_from_source\` with an empty \`get_stage_compile_error\`,
\`shader_create_from_spirv\` and \`storage_buffer_create\` hand back tagged RIDs, an
\`RDUniform\` built by handle takes the buffer's RID through \`add_id\`,
\`uniform_set_create\` accepts the one-element untyped array, and after the compute
list, \`submit\` and \`sync\`, \`buffer_get_data\` reads \`[1,2,3,4]\` back as
\`[2,4,6,8]\`.

The acceptance is that readback rather than the returned RID, and the reason is
the boundary the same runner measures. An array holding an \`RDShaderSource\` is
refused -- "does not inherit from 'RDUniform'" in the engine's own words -- but
refused *softly*: the varcall succeeds, the engine prints, and \`RID(0)\` comes
back, which is a well-formed tagged RID on the wire. A check that asserted only
"a tagged RID came back" would have passed against a uniform set that bound
nothing, which is the circular grading phases 14, 18 and 19 each caught somewhere
else.

Two things were measured before the chain was written, and one of them decided a
design. \`gd_classdb\` reports the parameter as a bare \`Array\` with no element
class, which removed the option of inferring the element type from ClassDB and
left the tagged form as the only fallback -- neither of which the engine turned
out to need. And \`compute_list_end\` takes no argument in 4.7.1 while
\`compute_list_dispatch\` takes group counts: an arity mistake there arrives as
\`invalid_args\` and reads exactly like a typed-array refusal, which would have
corrupted the finding the phase turns on.

The regrade is one rule and three headings, exactly the three the last \`### Next\`
projected: \`t2:compute_shader\` becomes \`t1:compute_shader\`, tutorial T2 goes 101
to 98, and no tool was added for them. \`t1:compute_buffer\` keeps its tier and
gains the half phase 18 left empty, since the buffer this runner creates carries
input data as a tagged \`PackedByteArray\`. The runner stays out of \`ci:phases\` for
the reason phase 18 does.

**Phase 21: the editor's error stream, and the argument the engine ate.** The
item the last \`### Next\` called clearest, and it turned out to rest on a
measurement three documents had wrong.

The engine's convention is to print and return, so an editor-side call that
fails softly reaches a client as a success carrying a useless value. The tool
that would explain it existed only in the game personality. Registering the same
pair on the editor was the whole plan; the plan did not survive the first
measurement. An editor launched with \`--log-file <path>\` answers
\`["--editor"]\` to \`OS.get_cmdline_args()\` -- the engine keeps what it
recognises and forwards only the remainder, which is the same mechanism that
makes \`--conduit\` work as an opt-in. So the cmdline scan that was supposed to
find the editor's log never fired once since phase 3, every read fell through to
\`user://logs/godot.log\` where the *game* writes, and on a machine where a game
had ever run the file existed, so the read succeeded and returned nothing. That
also retires the phase 3 note blaming the same silence on flush timing inside
the editor process: the handler was reading a different file.

The path therefore has to be supplied rather than discovered. \`gd_editor_launch\`
sets \`CONDUIT_LOG_FILE\` to the path it already passes to \`--log-file\`, and the
editor resolver reads that and refuses to fall back, because falling back is
what produced the silent wrong-file read. An unopenable log is now an error
rather than an empty tail: \`read_log_range\` returns a \`Result\` and the two
personalities answer differently, since for a running game an absent log is
transient and for the editor it means nobody said where it is.

*Accepted* by \`bun run phase21\`, headless and with \`--disable-eval\`:
\`get_node("Missing")\` returns null with no error while printing one,
\`gd_editor_get_errors\` returns that line, the runner's own read of the same file
taken before the tool call is the same line, an immediate second call is empty,
the log cursor still holds what the error cursor consumed, and a 64-byte read
reports \`truncated\`. A second editor with no log file answers
\`log_unavailable\`, and a third launched through \`gd_editor_launch\` -- the
shipped path, which picks its own log path rather than being handed one --
answers with the error too. Two checks are adversarial rather than agreeable: a sentinel
is planted in the game's \`user://logs/godot.log\` first, and neither editor's
answer may contain it -- without that, both halves would pass while reading the
wrong file, which is exactly how this survived eighteen phases. It is in
\`ci:phases\`, which phases 18 and 20 could not be: nothing here needs a display.

The phase 20 runner is the second acceptance, extended rather than replaced. It
proved a soft refusal by draining the editor's pipes, which is what an MCP
client cannot do; it now launches with a log file as well and asserts that
\`gd_editor_get_errors\` carries the same \`TypedArray\` refusal the pipe saw. Two
independent observations of one message, which is the gap closing rather than
being asserted closed.

One measurement decided the implementation rather than the design. From inside
the editor, \`FileAccess.open\` succeeds on absolute paths outside the project and
fails on the one file the engine's own logger holds open, while Rust's
\`std::fs\` reads it in the same process at the same moment -- so a GDScript or
eval version of this tool could not have worked on Windows.

The names diverge from whitepaper section 6.7, which says \`gd_get_logs\` and
\`gd_get_errors\` are meaningful in both contexts. The mechanism is what it
describes; the names are \`gd_editor_get_logs\` and \`gd_editor_get_errors\`,
mirroring \`gd_editor_screenshot\`, because the broker routes one MCP tool to one
bridge and both bridges are connected at once. They sit in \`collab\` beside that
screenshot rather than in \`runtime\`, which is the game group: an editor
diagnostic gated behind the game tools would vanish in the deployment that most
needs it.

**Phase 22: the hint the reflection surface dropped.** The item the last
\`### Next\` called clearest, and the only one of the last three that was as
small as it looked.

A member dictionary carries six keys and \`classdb.rs\` read three, so the
element class Godot puts in an argument's property hint never reached the wire:
\`Array[RDUniform]\` and a bare \`Array\` were one answer. \`hint\` and
\`hint_string\` now sit beside \`type\` on arguments, returns, properties, and
signal arguments, omitted when the engine has nothing to say.

Beside \`type\` rather than folded into it, which one measurement decided. A
composed \`Array[RDUniform]\` covers one hint kind and no more: an enum's value
list and a range's bounds do not fit in a type name, and those are 2966 of the
2997 hinted properties. One mechanism carries all of them, and leaving
\`type_label\` alone keeps \`project_tools.rs\` -- which reuses it for GDScript
tool signatures that feed a change-detection fingerprint -- out of the blast
radius.

The phase ships no \`element_type\` field, because the measurement that would
have justified one came back the other way. A typed array of a builtin element
could have encoded it as a Variant ordinal that only the engine's type table
expands; it does not. All 399 \`ARRAY_TYPE\` hints on method arguments and
returns use readable names, so a derived field would have been a second name for
\`hint_string\`. What the measurement did find is a split: the 5 nested
\`24/17:CompositorEffect\` forms all sit on properties, and method arguments --
the gap this was opened for -- are 399 bare and zero nested. It also found an
ordinal the engine emits and its own API dump does not name, which answers
\`UNKNOWN_41\` rather than vanishing.

*Accepted* by \`bun run phase22\`, headless and with \`--disable-eval\`: the two
members the last \`### Next\` named report \`RDUniform\` and
\`RDPipelineSpecializationConstant\`, \`Node.get_children\` names \`Node\` as its
return element, \`process_mode\` lists its five values and \`hframes\` its
bounds. The rest are adversarial rather than agreeable. A sweep asserts both
populations are non-empty -- some arguments name an element class, some bare
\`Array\` arguments name none -- which is what a bug that decorated every array
would fail. \`Object.connect\`'s arguments must still serialise as exactly
\`{name, type}\`, which is what makes the change additive rather than a reshape.
The bare/nested split is pinned from both sides: no method argument may carry
the nested form, and \`Compositor.compositor_effects\` must still arrive as
\`24/17:CompositorEffect\`, since asserting only the first would pass against a
handler that flattened the nested form on its way out. And the last check reads
\`Array[X]\` out of the class reference RST and compares 23 element classes
against the tool's answer, so the surface is graded against the engine's own
published notation rather than against itself; that one is skipped, loudly,
where no docs corpus resolves. It is in \`ci:phases\`: no display, no game, one
editor.

No tool was added and no rule changed, so the surface stays at 97 and every
tier in the tables below is what phase 21 left.

**Phase 23: paint a tilemap in one call, at edit time.** The first tool
decision the last \`### Next\` said was nobody's yet, and the only one of the
recent phases whose regrade came out larger than its implementation.

\`gd_tilemap\` wrote one cell per call, so the TileMap editor's Line, Rectangle
and Bucket Fill had no semantic equivalent: geometry an agent reimplemented, and
then spent a round trip per cell on. The paint ops close that -- \`paint\`,
\`line\`, \`rect\`, \`bucket_fill\`, \`scatter\`, \`pattern_get\`, \`pattern_set\`,
\`terrain_connect\`, \`terrain_path\`, \`fix_invalid_tiles\` -- and the split the
nomination predicted held: the geometry is the bridge's, computed engine-free
and unit-tested against Bresenham without an engine, while patterns and
terrains, the two headings that looked hardest, are single engine calls.

The design question the nomination left open turned out to be foreclosed rather
than open. The broker routes one tool name to one bridge, and the \`target\`
grammar picks an object inside a process after the bridge is already chosen, so
"reach the edited scene through the existing verbs" was never available: it
means looping \`gd_scene_node_call set_cell\`, which is the graded gap restated.
So \`gd_scene_tilemap\` is a twin, under the \`gd_object\` / \`gd_scene_object\`
precedent, over one shared handler.

The twin earns something the reach structurally cannot, and that is the argument
for it rather than convenience. \`editor/properties.rs\` refuses to undo-wrap
\`gd_scene_node_call\` because an arbitrary method call has no inverse. A paint op
has one: it reads every cell it is about to touch, applies, reads them again,
and records the difference as a do/undo pair. Two measurements shaped that.
\`set_pattern\` pastes rather than replaces, so a pattern-based undo would restore
every occupied cell and silently leave painted every cell that was empty
before -- the acceptance paints over a deliberate mix so that regression fails
rather than passes. And \`set_cells_terrain_connect\` changes cells nobody named:
connecting one cell re-tiles its side neighbours, so the snapshot covers the
named cells plus one ring from \`get_surrounding_cells\`, and the response reports
what changed rather than what was asked for.

One documented-looking hazard measured the other way. The class reference says
\`set_cell\` defers the layer's update to the end of the frame, which would make
\`bucket_fill\`'s default bounds and the terrain fit read a stale map. It does
not: what is deferred is the rendering, physics and navigation internals built
from the cells, not the cells, so \`update_internals()\` is called nowhere and
claimed nowhere. The acceptance pins it from outside anyway, because a future
engine that made it real would produce a silent wrong answer.

*Accepted* by \`bun run phase23\`, headless, one editor, \`--disable-eval\`, so it
is in \`ci:phases\`. Thirty-two checks, and the fixture is graded before anything is
graded against it: \`set_cells_terrain_connect\` against a TileSet with no terrain
set does nothing and returns nothing, so every terrain assertion would pass on
an empty fixture -- phase 21's silent-wrong-file failure in a new costume. The
fixture's sixteen tiles carry the sixteen distinct side-bit combinations and all
sixteen are read back, because a TileSet whose tiles are interchangeable is
precisely the one that makes a broken terrain call look like a working one. A
line is compared against Bresenham computed in the runner rather than against
the tool; a bucket fill must stop at a drawn ring and must be refused when its
origin is outside its bounds; a seeded scatter must reproduce exactly and a
different seed must not; undo must bring back both the occupied cells and the
empty ones; a terrain edit must change cells the call did not name, and undo
must restore those too; and the painted cells must survive \`gd_scene_save\` and a
reopen from disk, which is what edit-time painting is for.

Two of those checks exist because a review found what the others could not see.
Every edit-time write records one queued method pair per changed cell and is
capped at 4096 so one action cannot queue an unbounded number of them -- and
routing \`clear\` through that path made it refuse any layer over about 64x64,
an ordinary level, while the game half's \`clear\` took it. \`clear\` records a
\`tile_map_data\` property pair instead, one entry whatever the size, and the
acceptance clears a 70x70 layer and undoes it. The same review found the cap
being checked against a terrain op's named cells while the recorded list is
those cells plus a ring; it is checked against the recorded list now. \`bun run phase8\` is
the second acceptance, extended rather than replaced: the same ops against the
running game, reporting \`undoable: false\`.

The regrade is the larger half, and it is a split rather than a tier bump.
\`t2:tilemap_editor_page\` claimed thirteen headings on the strength of matching
its whole page, and only nine of them were about painting. \`Rendering\`,
\`Physics\` and \`Navigation\` are TileMapLayer inspector groups that fell past
\`t1:node_property\` because their one-word titles carry none of its keywords, so
they were graded "eval only" while being plain properties; they are T1 now.
\`Opening the TileMap editor\` is an editor panel, so it is T3. Meanwhile two
headings the nomination assumed were in the cluster were not: \`t1:node_add\` won
scattering and terrains on the substring \`"using "\`, which is the precedence
artefact \`section-rules.ts\`'s own header warns about, and both are T0 now.

One heading was deliberately not claimed. \`pattern_get\` and \`pattern_set\` cover
the TileMapLayer half of "Saving and loading premade tile placements using
patterns" -- make a pattern from a selection, paste one elsewhere -- but the
heading's subject is saving patterns into the TileSet's Patterns tab, which is
\`TileSet.add_pattern\` and belongs to \`gd_resource_call\`. It stays T1, with a
\`via\` that names both halves, rather than becoming a T0 claim resting on one of
them.

Surface 97 to 98. Unlike the last two phases, \`docs/coverage-matrix.json\` is not
byte-identical: tutorial headings move T2 98 to 85, T0 389 to 401 and T3 70 to
71, and members T0 232 to 239 for the seven TileMapLayer methods the paint ops
front.

**Phase 24: draw on a node, not beside one.** The second tool decision the
\`### Next\` list said was nobody's yet, and the two clusters it did not take were
closed by evidence rather than left unweighed.

\`gd_render debug_draw\` could always put five primitives on a bridge-owned node
under the scene root. The custom-drawing tutorial is about something else: a
node drawing *itself*, in its own local space, so the drawing follows its
transform, sits at its z-order and is clipped by its parent. An overlay parked
at the root reaches none of that, which is what "no semantic equivalent" meant
here. \`gd_draw\` carries the \`CanvasItem\` verbs onto the target: \`line\`,
\`dashed_line\`, \`polyline\`, \`polyline_colors\`, \`multiline\`, \`multiline_colors\`,
\`arc\`, \`circle\`, \`ellipse\`, \`ellipse_arc\`, \`rect\`, \`polygon\`,
\`colored_polygon\`, \`string\`, \`texture_rect\`, \`set_transform\`, plus \`batch\`,
\`list\` and \`clear\`. \`batch\` is load-bearing rather than a convenience: a tool
that appended one primitive per call would be the exact defect phase 23 existed
to fix, restated in a new place.

The mechanism was measured, because the documentation does not settle it.
\`CanvasItem.draw_*\` refuses to run outside a draw pass, so the two candidates
were a bridge-owned child replaying a list from its own \`_draw()\`, or
\`RenderingServer.canvas_item_add_*\` straight onto the target's own canvas item.
The direct path works, and is already in the target's local space -- and then
loses everything on the next redraw. The four triggers do not agree: \`modulate\`
and a parent move keep the commands, \`queue_redraw\` and a visibility toggle
discard them, with no error and nothing to inspect. A script calling
\`queue_redraw\` is ordinary, so that path would lose an agent's drawing silently
and at a moment nothing connected it to. Hence the child, which owns its own
redraw. One \`Node2D\` overlay serves a \`Control\` target too, because a Control's
draw origin is the top-left of its rect, exactly where a child at \`(0, 0)\` sits.

The parameters are not uniform and the tool refuses rather than drops. 4.7's
\`draw_polygon\` and \`draw_colored_polygon\` take no \`width\` and no \`antialiased\`;
\`draw_circle\` names its centre \`position\` where \`debug_draw\` calls the same
argument \`center\`. \`gd_draw\` follows the engine, and an argument an op does not
have is an error naming the ones it does, because an argument silently dropped
reads as a capability the engine does not provide.

*Accepted* by \`bun run phase24\`, twenty-five checks. It is the first eval that
reads pixels back, and it does so through verbs that already existed --
\`get_viewport\`, \`get_texture\`, \`RenderingServer.frame_post_draw\`, \`get_image\`,
\`get_pixel\` -- so nothing here is eval in disguise. It needs a real display,
which is why it is not in \`ci:phases\` alongside phase6, phase18 and phase20.
The checks are adversarial in the same way phase 23's were. The fixture puts the
target under a parent at \`(400, 250)\`, so an implementation that kept
\`debug_draw\`'s screen-space overlay paints the right colour and still fails; the
same rectangle is drawn \`filled\` and unfilled and the centres must differ, so an
implementation ignoring \`filled\` cannot pass on "the colour is present"; a batch
with a bad second entry must leave the first undrawn rather than a prefix; and
the rejected mechanism is driven too, so the measurement that rejected it is
pinned from outside rather than asserted once and trusted.

Two checks exist because a review found what the others could not. \`clear\`
freed the overlay with \`queue_free\`, which deletes at the end of the frame while
the dispatcher drains up to \`max_commands\` within it -- so a draw issued in the
same drain still found the node by name, appended to it, answered success and
lost the drawing. It is detached with \`remove_child\` first now, and the
acceptance issues the two calls without awaiting in between, which fails without
the fix. And \`set_transform\` was claimed in \`coverage-map.ts\` with nothing
behind it: it changes where *later* commands land, and no other check put a
shape after one, so a no-op would have passed the whole file.

The regrade moves fifteen headings and corrects one that predates the phase.
Eleven of the page's headings are the primitives and their parameters, and they
are T0. \`Antialiased drawing\` is among them, on two tools rather than one: the
page exists *because* some verbs lack the parameter, and the workaround it
prescribes is 2D MSAA, which \`gd_render viewport_set\` already reaches through
\`msaa_2d\`. \`Updating\` is T1 rather than T0, understated on purpose -- \`gd_draw\`
redraws its own overlay so an agent never issues \`queue_redraw\`, but the
heading's subject is the call. \`Tools\` and \`Animation\` are T1: they are about
writing a script, which \`gd_script_create\` does. And \`Show the drawing while
editing\` was T3 on \`t3:editor_ui\`, won by a needle meant for editor panels; its
subject is the \`@tool\` annotation, so it is T1 with the other two -- the same
precedence artefact phase 23 found when \`t1:node_add\` had taken two headings on
\`"using "\`.

That heading is also the reason there is no editor twin, and the asymmetry with
phase 23 is a finding rather than an omission. Tilemap cells are saved data, so
painting them needed a bridge that writes the edited scene. What a project saves
of a custom drawing is a \`@tool\` script with a \`_draw()\`, which
\`gd_script_create\` already writes. A \`gd_scene_draw\` would add a name without
adding a capability, and could not put the drawing in the scene, which is the
thing the heading is about.

Surface 98 to 99, one tool rather than a pair. \`docs/coverage-matrix.json\`
moves: tutorial headings T2 85 to 70, T0 401 to 413, T1 1315 to 1319 and T3 71
to 70, and members T0 239 to 252 for the thirteen \`CanvasItem\` draw methods the
ops front.

**Phase 25: measure whether the last T2 clusters are gaps.** No tool. The
\`### Next\` list above suspected two of the four remaining T2 rules of
overstating what was missing, so this phase read all 70 headings they held and
graded each on its body. 61 moved and 9 stayed. Its own acceptance,
\`bun run phase25\`, exists because a regrade can ship without a check, and the
criterion would then be "the numbers moved".

The load-bearing finding is that \`gd_editor_plugin\` goes through
\`EditorInterface::set_plugin_enabled\`, so enabling instantiates the plugin
script and runs its \`_enter_tree\` -- which phase 15's marker fixture has shown
since phase 15, and which is exactly where these pages put
\`add_import_plugin\` and \`add_autoload_singleton\`. The registration has no
*dedicated* verb, and that is not the same as unreached: \`gd_asset_add\` writes
\`plugin.cfg\`, \`gd_script_create\` writes the scripts, and the engine performs
the registration itself. It persists too, because the project's own plugin does
it -- the specific objection the old backstop raised. The runner walks the
\`import_plugins\` tutorial end to end to show the registration is real and not
merely executed: it authors the plugin with the tools, enables it, adds a file
with an extension only that plugin recognises, reimports, and reads the sidecar
back. \`importer\` is the plugin's own name, the \`[params]\` carry the option the
plugin declared, and an artifact exists, so an implementation where enabling
only wrote a settings key would leave the file unclaimed and fail.

Two headings on those pages need none of that argument. "A custom node" in 4.7
does not call \`add_custom_type\`: it is a \`class_name\` script with an \`@icon\`
annotation, which the page says "automatically register[s] the node in the
Create New Node dialog", and the visual shader page states outright that no
\`plugin.cfg\` is needed. Both are \`gd_script_create\`.

The 61 did not move on one lever, which is the whole defense. 39 went to T1: 18
to plugin authoring, 9 to the translation API the i18n pages present by name
(\`tr\`, \`tr_n\`, \`String.format\`, and the four \`Control\` properties the
bidirectional heading lists), 6 to \`@tool\` script authoring on a page filed
under plugins that never mentions \`plugin.cfg\`. 10 went to T0, each naming its
own mechanism in its own body -- "the pseudolocalization properties that can be
configured through project settings", the Import dock options on a \`.csv\`, and
"Loading a messages file in Godot", which is Localization > Translations >
Add..., the same action \`t0:translation_registration\` already graded T0 one
page over. 12 stopped being actions: six are the gettext command-line tools
(\`msginit\`, \`msgmerge\`, \`msgfmt\`), host programs the engine is not running
for, on the precedent \`external:video\` set for ffmpeg.

Six of the 70 were pure precedence artefacts, and the fix was scoping rather
than judgment: unscoped, \`t2:gettext\`'s needle \`placeholder\` had won headings
about adding cylinders in the 3D tutorial, script-template placeholders, and
GDScript format specifiers. This is the third phase running to find one --
phase 23 on \`"using "\`, phase 24 on the editor-panel needles.

What stayed is stated as precisely as what moved. The four POT headings are the
gap \`docs/api-gaps.md\` already settled against, unchanged. "Running one-off
scripts using EditorScript" is T2 by definition rather than omission: running
arbitrary code once in the editor is what \`gd_editor_eval\` is. And four import
headings stayed for two newly separated reasons -- \`_subresources\` is a real
\`ResourceImporterScene\` property in 4.7 that no measurement has confirmed is
writable, and "Using animation libraries" is not a \`[params]\` value at all but
the \`[remap] importer\` key, which \`write_import_settings\` does not touch. The
runner drives that refusal, so the rows that did not move are pinned from
outside too, the way phase 24 drove the mechanism it had rejected.

Surface 99, unchanged. \`docs/coverage-matrix.json\` moves: tutorial headings T2
70 to 9, T0 413 to 424, T1 1319 to 1357, and the action denominator 1987 to
1975 as twelve headings became prose. T3 and T5 are untouched, and no member row
moves, because no tool shipped.

### Next

The tutorial sweep has 9 headings left at T2, and after this phase each one
names a specific thing rather than a page.

\`t2:import_authoring\` (4) is the only cluster with an open question. Three of
its headings are \`_subresources\`, a documented \`ResourceImporterScene\`
\`Dictionary\` option the Import dock hides, so \`gd_import_settings\` is already
the right shape for them -- but three links have to hold and none is measured:
that a scene's \`.import\` sidecar actually carries the key (\`has_section_key\`
gates every write, so absence is a hard error), that \`json_to_variant_typed\`
builds a nested Dictionary-of-Dictionaries, and that a glTF fixture exists to
try it on, which \`example-project/\` has no 3D asset for. That is a real phase
and it is small. "Extracting materials to separate files" would still not fall
to it, because \`use_external/path\` names a \`.tres\` the Advanced Import Settings
dialog writes, and "Using animation libraries" needs the \`[remap] importer\`
key, which is a different write from a different section.

\`t2:gettext\` (4) is closed, not pending. POT extraction is \`EditorNode\`'s own
\`POTGenerator\`, exposed nowhere in \`ClassDB\`, and \`pot_add\`/\`pot_remove\` over
\`translations_pot_files\` was considered and rejected in \`docs/api-gaps.md\`: it
manages the source list for a button nothing can press. The remaining
\`t2:plugin_authoring\` heading (1) is closed in the same sense, from the other
direction -- \`gd_editor_eval\` is the equivalent of running an \`EditorScript\`,
so a tool would be a second name for one that exists.

Phase 25 leaves one seam of its own. Neither \`gd_asset_add\` nor
\`gd_script_create\` creates the directory it writes into, and there is no
directory-creating verb, so \`res://addons/<name>/\` comes from
\`DirAccess.make_dir_recursive_absolute\` through the \`class:\` grammar. The
composition works and the acceptance uses it, but the failure is invisible until
a write fails and the error does not name the cause.

Phase 24 leaves two. \`MAX_DRAW_COMMANDS\` is 4096 by analogy with
\`MAX_PAINT_CELLS\`, and like that number nothing has measured where a replayed
command list actually begins to cost a frame, so it is a defensible guess rather
than a finding. And \`draw_mesh\`, \`draw_multimesh\`, \`draw_primitive\` and the
\`char\`/\`msdf\`/\`lcd\` variants are deliberately unfronted: each needs a resource
or a text-server detail the op set does not carry. Neither is claimed anywhere.

Phase 23 leaves two, unchanged. \`MAX_PAINT_CELLS\` has the same unmeasured
quality, and the paint ops are TileMapLayer-only: a GridMap refuses them by
name, which is honest, but a 3D level is still written one cell per call.
Whether 3D wants the same geometry is a real question and a poor next phase --
it would reuse the Bresenham and flood geometry, but GridMap headings are graded
elsewhere, so it would move the matrix by roughly nothing.

Phase 22 leaves one, and it is bounded: five properties report their element
class in the editor's nested \`24/17:CompositorEffect\` form rather than as a bare
name, and the string is passed through as the engine wrote it. Rewriting it
would mean inventing a form the engine does not use. No method argument is
affected, which is why this is a note rather than an item.

Phase 21 leaves one, and it is a limitation rather than a gap: an editor a human
opened by hand has no log tool, because nothing told it to write a log and
nothing can tell it afterwards. The bridge has nothing to read there, so the
honest answer is \`log_unavailable\` naming the fix, which is what it returns.

Two more carried forward, unchanged. The per-member via strings in the
class-reference tables say \`target: object:...\` for static methods, which
\`class:<Class>\` has made merely imprecise rather than wrong; fixing it means
teaching \`extract-docs.ts\` to read the \`static\` marker. And \`CallError\`'s kind is
not public in gdext 0.5.5, so every dispatch failure reports \`invalid_args\`; if
a later gdext exposes it, the split is one function.

XR is deliberately absent from this list. It needs hardware and a runtime the
bridge cannot simulate, and the honest answer is to say so rather than to ship a
tool that cannot work.

`;
}

if (import.meta.main) {
  const root = resolveDocsRoot();
  const result = runAudit(root);
  // A coverage map that names members the reference does not have would
  // understate T0 without failing anything, so this is fatal rather than a note.
  const stale = staleClaims(result.classes);
  if (stale.length > 0) {
    console.error(`coverage-map.ts makes ${stale.length} claim(s) the documentation does not back:`);
    for (const problem of stale) console.error(`  ${problem}`);
    process.exit(1);
  }
  // The tutorial half of the same guarantee. Fatal for the same reason: a rule
  // that never wins is either dead or shadowed, and both mean the table is
  // reporting a reason nobody can reach.
  const inert = staleSectionRules(result.sections);
  if (inert.length > 0) {
    console.error(`section-rules.ts has ${inert.length} rule(s) that never win a heading:`);
    for (const id of inert) console.error(`  ${id}`);
    process.exit(1);
  }
  // --check runs the audit and both guards and writes nothing. Regenerating
  // stores a new 8 MB LFS version, so CLAUDE.md reserves it for when the
  // numbers are wanted -- which means a rule edit is likely to skip it, which
  // is exactly how the tutorial rules rotted for two phases. This is the cheap
  // door: after editing coverage-map.ts or section-rules.ts, run it.
  if (Bun.argv.includes("--check")) {
    const checked = summarise(result);
    console.log(
      `docs ${checked.docsVersion}: ${checked.members.total} members, ${checked.sections.actions} tutorial actions, ${checked.sections.unclassified} unclassified`,
    );
    console.log(`members by best tier: ${JSON.stringify(checked.members.byBestTier)}`);
    console.log(`tutorial headings by tier: ${JSON.stringify(checked.sections.byTier)}`);
    console.log("rules check out; nothing written");
    process.exit(0);
  }

  const docs = path.join(import.meta.dir, "..", "..", "docs");
  const markdown = path.join(docs, "coverage-matrix.md");
  const json = path.join(docs, "coverage-matrix.json");
  fs.writeFileSync(markdown, render(result));
  fs.writeFileSync(
    json,
    `${JSON.stringify(
      {
        summary: summarise(result),
        // Carried in the sidecar so a consumer does not have to hardcode the scale.
        tiers: TIER_LABEL,
        capabilities: capabilityIds(result.tools.maximal),
        members: result.members,
        sections: result.sections,
      },
      null,
      2,
    )}\n`,
  );
  const summary = summarise(result);
  console.log(`wrote ${markdown} and ${json}`);
  console.log(
    `docs ${summary.docsVersion}: ${summary.members.total} members, ${summary.sections.actions} tutorial actions, ${summary.sections.unclassified} unclassified`,
  );
}
