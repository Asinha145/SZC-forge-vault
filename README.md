# SZC Forge Vault — Navisworks-style web IFC viewer

A fully client-side IFC viewer: load an IFC, inspect every property set,
filter/select elements, control visibility, attach **SZC-ARMF** custom
metadata per element, and export a new IFC with that metadata appended as
real `IfcPropertySet` entities. No backend — only a static file server
(WASM cannot load over `file://`).

Built with [web-ifc](https://github.com/ThatOpen/engine_web-ifc) 0.0.77
(parsing **and** writing) and [three.js](https://threejs.org) 0.185
(rendering). All libraries are vendored in `lib/` — no CDN, no build step,
no framework.

## Run it

From this folder:

```
python -m http.server 8000
```

then open <http://localhost:8000>. (Python 3.13 serves `.wasm` with the
correct MIME type; any static server works — `node test/serve.mjs 8000` is a
zero-dependency alternative included here.)

Load a model with **Open IFC…** or by dragging an `.ifc` file onto the page.

**Multiple models:** Open IFC… accepts a multi-selection (Ctrl+click in the
dialog) and loads all picked files into one scene; **+ Add** appends more
files to the current scene (e.g. the next lift's model); **Shift+drop** also
appends, a plain drop replaces. Models of the same site stay correctly
aligned: every model loads in raw world coordinates and shares one scene
origin (captured from the first model), instead of each being re-centred on
its own origin. Express IDs are namespaced per model (each model is offset
past the previous model's highest express ID — a fixed 10M step collided on
split IFCs that keep their parent model's IDs), so selection, filtering and
the property panels work across models. SZC-ARMF
**export stays single-model** and is disabled while more than one model is
loaded. Note: this rework also fixed a latent axis bug — web-ifc streams
geometry Y-up (three.js convention), which the viewer previously displayed
as-is with Z-up cameras, rendering models rotated 90°; geometry is now
converted back to IFC Z-up at load, so Top/Front/etc. views are true.

## Using the viewer

| Interaction | Effect |
|---|---|
| Left-drag | Orbit |
| Right-drag | Pan |
| Wheel | Zoom |
| Click | Select element (properties open in right panel) |
| Ctrl+click | Add/remove element from selection |
| Shift+drag | Box/marquee select (Ctrl+Shift+drag adds to selection) |
| Top/Bottom/Left/Right/Front/Back/Isometric | Standard views |
| Perspective/Orthographic button | Projection toggle |
| Hide / Hide Unselected / Unhide Selected / Unhide All | Visibility, driven by the current selection |

**Measure:** the **Measure** toolbar button enters measure mode — click two
points on the model to place markers, a line and a distance label (metres,
plus ΔX/ΔY/ΔZ); a third click starts a new measurement. Clicks in this mode
measure instead of selecting, so the 3D selection is left untouched. **Esc**
clears the current measurement without leaving the tool; click **Measure**
again to return to normal selection. Distances read the model's raw
coordinate units labelled as metres — the standard IFC project-unit
convention — rather than parsing `IfcUnitAssignment`.

**Clip planes:** **Clip X / Y / Z** each toggle an axis-aligned section cut
through the model (Tekla-style); all three can be active at once. The
slider sweeps the cut through the model's actual extent on that axis, and
**⇄** flips which half is clipped away. Selection, the measure tool and
marquee-select all respect the active clip planes — nothing clipped away is
pickable, matching what's on screen (three.js's raycaster otherwise ignores
`renderer.clippingPlanes`, so `viewer.js` filters hits against the same
planes explicitly).

**Selection tree (left panel):** choose a property set → property → click a
value to select and highlight every matching element. The value list is a
multi-select listbox: **Ctrl+click** toggles individual values in and out of
the pick, **Shift+click** picks the whole range from the last clicked value —
the 3D selection is the union of all picked values' elements.

**Properties (right panel):** one read-only tab per property set found in
the source IFC (source metadata is *never* modified), plus:

**SZC-ARMF tab** — present for every element. A Module | Value table whose
first row's Module is fixed to `Part Type 2`; **+** adds free-text rows and
**−** removes an added row (the Part Type 2 row cannot be removed).
Every keystroke autosaves to `localStorage`, keyed by the loaded filename +
the element's IFC GlobalId, so edits survive page reloads. Rows with both
cells filled are the ones exported.

**Export button:** writes, for each element with SZC-ARMF data, a new
`IfcPropertySet` (Name = `SZC-ARMF`, one `IfcPropertySingleValue` per row)
plus an `IfcRelDefinesByProperties`, appended to a fresh copy of the
original file, and downloads it as `<original-name>-SZC.ifc`. Existing
entities are untouched — the export re-opens the pristine original bytes,
so repeated exports never duplicate psets and the source structure is
preserved exactly (new lines are appended after the existing maximum
express ID).

**Data Link (Excel ↔ model, BIMSens-style):** the **Data Link** toolbar
button opens a bottom grid. **Load Excel/CSV…** (replace) or **+ Add**
(append) one or more `.xlsx`/`.csv` files; rows of all files share one grid,
columns merged by header name. **Link** pairs a column with a model property
(default `GlobalId` ↔ the IFC GlobalId; any pset › property works) — exact,
whitespace-trimmed and case-sensitive, across every loaded model; the status
line reports matched / unmatched / blank / duplicate keys instead of hiding
them. **3D → Grid** shows (and selects) the rows of the elements picked in
3D; **Grid → 3D** selects the elements of clicked rows (Ctrl / Shift work).
Edit by double-clicking a cell (one row), Ctrl+double-click or **Apply to
selected** (every selected row, one column). The link column is read-only.
Every column header has an Excel-style **▾**: Sort A→Z / Z→A (numbers
numerically, blanks last) and a searchable value checklist with counts
(only values left by the other columns' filters are offered); filters stack
on top of the 3D → Grid rows, **Clear filters** resets them. As in Excel, a
bulk edit only changes selected rows that are *shown* — rows hidden by a
filter are skipped and reported. **Select all shown** (or Ctrl+A in the grid)
selects the filtered rows. **+ Column** adds an empty, editable column; on
export it becomes a real header after each file's last column.
**Export Excel** downloads each source file as `<name>_edited.xlsx`: the
original workbook with only the edited cells rewritten, plus a `Changes`
sheet (Excel row, link key, column, old, new). Excel only — the IFC is never
modified. Edits are held in memory until exported (closing the page warns).
Limits: very large sheets (≈ 3M+ cells, worksheet XML > ~0.5 GB) can't be
parsed by browser JavaScript and are refused with a message; cell styles are
not preserved (values, formulas and number formats are).

**Resizable panels:** drag the edge of the left, right or Data Link panel;
double-click an edge to reset. Sizes are remembered per browser.

**Cage Studio (overlay mode):** when `overlay/viewer_overlay.json` exists (the
folder is gitignored — project data never goes to the public repo), a
toolbar group and a left-panel legend appear. The current overlay is built by
`Python Code\build_combined_viewer_overlay.py`, merging both buildings'
outputs into one file keyed by GlobalId:
- `Python Code\hoj_cage_split_proposal.py` — V1 "Proposed UAL" (a split
  proposal within each existing New UAL), run once per building.
- `Python Code\hoj_freeform_cage_engine.py` — V2 "New Proposed Cage" (a
  free-form split scoped per old New UAL for shape recognition, then merged
  across New UAL/model boundaries where geometrically collinear).
- `Python Code\bar_role_reclassify.py` — a second, independent layer: the
  org's existing bar classification ("Assumption 1") checked against the
  Transverse Ruleset's per-bar criteria, producing a "Rule-Checked" role
  where the evidence disagrees.
- `Python Code\freeform_geometric_cage_engine.py` — V3 "New Proposed Cage",
  a from-scratch rebuild: the WHOLE combined 1HOJ+1HL1/HLA bar population is
  grouped purely by (Building [reporting only], Pour Type, real construction
  Level) with NO New UAL/Assembly Level/UAL Key read anywhere. Wall/Beam
  geometry comes from topological skeleton-graph decomposition
  (`Python Code\skeleton_wall_graph.py` — skimage skeletonize + a networkx
  pixel graph, replacing the row/column band-scan entirely) restricted to
  Main Bar-only occupancy (a validated mesh/CPLR-aware definition, exposed
  as its own column); Slab/Raft/Cover Slab use all-bar connected components
  with opening-aware subdivision (real internal voids bias the capacity-
  split cut lines). See that module's docstring and the output workbook's
  RulesNew/Assumptions sheets for the full validated design history,
  including one openly-disclosed unresolved finding (an elevated corner-lap
  flag rate, investigated but not fully root-caused within the session).

Colour modes: **Current UAL**, **Proposed cage (V1)**, **New Proposed Cage
(V2, per-UAL free-form)**, **New Proposed Cage (V3, UAL-free geometric)**,
**Joint flags (V1/V2/V3)** (red = bent corner-lap bars, orange = straight
bars crossing a proposed joint, green = clean), **Main Bar (V3)** (blue =
defines wall/beam geometry, grey = does not), **Level (V3)** (the one real
label V3 still reads, for transparency), **Mesh / Links**,
**Reclassification** (grey = unchanged, coloured = which rule fired).
Elements without an overlay record are faded. Legend rows show per-group
counts; clicking one selects that whole group. The info box shows the
last-picked bar's full history: current UAL, all three proposals, Main Bar/
Level (V3), and its role before/after reclassification with the specific
rule.
**Share with Claude** writes the current *visible* selection to
`claude_selection.json` (requires `node bridge.mjs [port]` — same static
server plus a POST endpoint; under a plain static server the JSON downloads
instead). A Claude Code session then reads that file to know exactly which
bars you are pointing at.

**Portfolio overlay (2026-07-27, all 44 buildings):** the V1 method re-run
from raw CSV across the whole SZC portfolio (23.5M bars) doesn't fit in one
overlay file the way HOJ+HLA's did (that one alone was 230MB — the full
portfolio would be 5GB+). Instead, `Python Code\build_portfolio_overlays.py`
writes one file per building — `overlay/portfolio/overlay_<TOKEN>.json`,
TOKEN = the building code embedded in the IFC filename itself (e.g. "HCA"
from `HPC-OH1251-AU-HCA-MDL-...ifc`) — and the viewer fetches only the
file(s) matching whichever model(s) you actually open, on load. **Just open
any IFC as normal — no extra step needed.** Two new colour modes appear
alongside the existing ones: **New Proposed UAL V1 (portfolio, all
buildings)** and **EW/NS (portfolio, all buildings)** (blue = EW, yellow =
NS, grey = non-wall). **Current UAL** now also reads from the portfolio data
when a building has no HOJ/HLA-era static overlay, so it works for every
building uniformly. A building with no `overlay_<TOKEN>.json` (not every one
of the 44 has both portfolio data *and* a local IFC — check
`overlay/portfolio/manifest.json` for bar counts per building) simply stays
faded in the two new modes, same as any other out-of-scope element.

**Debugging:** after a load, `window.ifcModel` exposes the full model —
`elements` (per-element pset hierarchy), `globalIdToExpress`, `filterIndex`,
`state`, `viewer`, and the raw web-ifc `api`.

## Testing

Automated smoke test (Playwright on the system-installed Edge — no browser
download):

```
cd test
npm install
npx playwright test
```

Covers: load + element count, pset dropdown population, filter-driven
selection, click/ctrl+click, shift+drag box select, orbit/pan/zoom, all
visibility buttons, the measure tool (distance label, selection untouched,
Esc-clears), clip planes (renderer + raycasting + marquee all agree on
what's clipped away), projection toggle + standard views, SZC-ARMF autosave
surviving a reload, and export validation — the downloaded file is
re-parsed with web-ifc and the SZC-ARMF pset is checked against the correct
GlobalId, values, and original element counts. Console errors fail the test.

`node test/qa-screenshots.mjs` regenerates the manual-QA screenshots in
`test/qa-screenshots/`. The manual checklist is in `MANUAL_QA.md`.

The test fixture is
`..\Solving Dataset\2hwx0208ac1_run\input\2HWX0208AC1.ifc`
(418 elements, IFC2X3, 17 property sets).

## Project structure

```
index.html               layout: toolbar / filter panel / viewport / property tabs
css/style.css
lib/                     vendored: web-ifc 0.0.77 (browser build + wasm), three.js 0.185
js/
  main.js                bootstrap + wiring only (no domain logic)
  state.js               selection/visibility state, pub-sub events
  storage.js             SZC-ARMF localStorage persistence
  ifc/
    modelLoader.js       web-ifc init, geometry -> one merged mesh per element
    propertyIndex.js     pset traversal + duplicate-shadowing fix + filter index
    exporter.js          SZC-ARMF pset writing on a fresh copy, STEP download
  viewer/
    viewer.js            scene, dual cameras, standard views, materials, queries
    picking.js           click / ctrl+click / shift+drag marquee
    measureTool.js       point-to-point distance measurement
  ui/
    filterPanel.js       pset -> property -> value selection tree
    propertiesPanel.js   Navisworks-style read-only tabs
    armfTab.js           editable SZC-ARMF table
    clipPanel.js         X/Y/Z section-plane controls
test/                    Playwright smoke test + static server + QA screenshots
```

## Design notes

- **Property traversal** ports `ifc_property_extractorv3.py`: one pass over
  `IfcRelDefinesByProperties` → `IfcPropertySet` → `IfcPropertySingleValue`
  leaves, with each pset parsed once (cached). It includes the v3
  *duplicate-property shadowing fix*: when a pset holds two same-named
  properties (one populated, one null), the first non-null value wins
  instead of file order silently dropping data.
- **Indexes are built once at load**: `filterIndex`
  (pset → property → value → Set of elements) makes every selection-tree
  lookup O(1); `globalIdToExpress` makes export lookups O(1). Nothing
  re-traverses the IFC after load.
- **Geometry**: one merged `BufferGeometry` per element, colours baked as
  vertex colours, two shared materials (opaque/transparent) + one shared
  highlight material. Selection = material swap; hide = `mesh.visible`.
  No geometry ever rebuilds after load. Models open with
  `COORDINATE_TO_ORIGIN` so large site coordinates keep float precision.
- **IFC is Z-up** — cameras use `up = +Z` (plan views temporarily use +Y to
  avoid a degenerate up vector).

## Extension points

- **More custom psets**: the SZC-ARMF name and row schema live in
  `armfTab.js`/`storage.js`/`exporter.js`; a second custom pset means
  parameterising those three modules by pset name (including the
  localStorage key scheme) — contained, but a deliberate step, not free.
- **Property editing / search / colour overrides**: `propertyIndex.js`
  already holds the full hierarchy in Maps; UI panels are isolated modules
  subscribed to `state` events.
- **Very large models**: swap per-element meshes for `BatchedMesh` /
  instancing inside `modelLoader.js` + `viewer.js` (the `expressID` →
  display-object contract is the only interface), add three-mesh-bvh for
  raycasting, and move SZC-ARMF storage to IndexedDB (swap `storage.js`).
- **BCF**: the viewer exposes camera/scene/picking; a BCF panel would attach
  to `state` events the same way `measureTool.js`/`clipPanel.js` do, without
  touching existing modules.
- **Arbitrary-orientation clip planes**: `clipPanel.js`/`viewer.setClipPlane`
  only do axis-aligned cuts (a `THREE.Plane` per axis); a rotatable section
  plane would mean a drag gizmo and a non-axis-aligned normal, not a new
  architecture.
