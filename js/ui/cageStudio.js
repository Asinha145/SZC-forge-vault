/**
 * Cage Studio — cage break-up overlay for the HOJ/HLA split proposals.
 *
 * Reads overlay/viewer_overlay.json (GlobalId -> record) — additive schema:
 *   cur, prop, flag, sub, layer   — V1 "Proposed UAL" per-building split
 *                                   (Python Code\hoj_cage_split_proposal.py)
 *   prop2, flag2                  — V2 free-form "New Proposed Cage", per-old-
 *                                   UAL scoped shape recognition + cross-UAL
 *                                   merge (Python Code\hoj_freeform_cage_engine.py)
 *   role1, role2, rule            — Bar Role Assumption 1 / Rule-Checked +
 *                                   which rule fired, if any
 *                                   (Python Code\bar_role_reclassify.py)
 *   prop3, flag3, main3, lvl3     — V3 "New Proposed Cage": whole-population,
 *                                   UAL-free geometric engine (skeleton-graph
 *                                   wall/beam decomposition, opening-aware
 *                                   slab subdivision). main3 = Main Bar
 *                                   (Yes/No) driving wall/beam geometry;
 *                                   lvl3 = the one real Level label V3 still
 *                                   reads (Python Code\freeform_geometric_cage_engine.py)
 * Fields a given overlay file doesn't have simply read as undefined and are
 * treated as "no key" (faded) for that mode — older overlays with only the
 * V1 fields still work, just without the newer colour modes populated.
 * If the overlay file is absent entirely the module stays dormant and the
 * viewer behaves exactly as shipped.
 *
 * PORTFOLIO overlay (2026-07-27, additive, separate mechanism): the V1
 * method re-run from raw CSV across the whole 23.5M-bar / 44-building
 * portfolio doesn't fit in one file the way HOJ+HLA's 949k-bar overlay did
 * (that alone was 230MB — scaled to the full portfolio it'd be 5GB+). So
 * instead of preloading one overlay, one per-building file
 * (overlay/portfolio/overlay_<TOKEN>.json, built by
 * Python Code\build_portfolio_overlays.py) is fetched lazily, only for
 * whichever building(s) are actually opened. TOKEN = the building code
 * embedded in the IFC filename itself (e.g. "HCA" from
 * "HPC-OH1251-AU-HCA-MDL-301593...ifc") — see #tokenFromFilename. Adds
 * cur4 (current New UAL), prop4 (New Proposed UAL V1), ewns4 (EW/NS) —
 * merged into the same per-GlobalId record the static overlay uses, so
 * every mode below works uniformly regardless of which file a bar's data
 * came from. A building with no matching overlay_<TOKEN>.json (not every
 * building has been through the pipeline, or has no local IFC in the first
 * place) simply fails the fetch and that model's bars stay faded in
 * portfolio modes — same graceful-absence behaviour as everything else here.
 *
 * Colour modes recolour elements by swapping userData.baseMaterial (the same
 * contract applySelection uses to restore de-selected meshes), so selection
 * highlighting and visibility keep working unchanged. Elements without an
 * overlay record (out of scope, e.g. slab bars in a walls-only overlay) are
 * faded grey in overlay modes.
 *
 * "Share with Claude" POSTs the current visible selection to
 * /claude-selection (bridge.mjs writes claude_selection.json next to
 * index.html); if the server is plain-static the same JSON downloads as a
 * file instead.
 */
import * as THREE from "three";

const FLAG_COLORS = new Map([
  ["corner_lap", 0xe64545],     // bent bar lapping across a proposed joint
  ["crosses_joint", 0xf2a33c],  // straight bar crossing a proposed joint
]);
const OK_COLOR = 0x3fa66a;
const MAIN_BAR_COLORS = { true: 0x4d9de0, false: 0x999999 };  // Yes = blue, No = grey
// role1 == role2 (untouched by any rule) is by far the largest group in
// "Reclassification" mode — a fixed neutral colour for it keeps the legend's
// golden-angle hue walk meaningful for the (much smaller, more interesting)
// groups of bars a rule actually changed.
const RECLASS_UNCHANGED_COLOR = 0x4a4f57;

const $ = (id) => document.getElementById(id);

// Building token embedded in every model filename, e.g.
// "HPC-OH1251-AU-HCA-MDL-301593-U1_Ver1_D.06.ifc" -> "HCA". Matches the same
// token build_portfolio_overlays.py names its per-building files after
// (Builing with any leading digits stripped — "1HCA" -> "HCA").
const FILENAME_TOKEN_RE = /HPC-[A-Z0-9]+-(?:AU|U1|U2)-([A-Z0-9]+)-MDL/i;

export class CageStudio {
  #matCache = new Map();  // mode|key -> material
  #fadedMat = null;
  #expressToGid = new Map();
  #mode = "default";
  #portfolioTokensLoaded = new Set();  // building tokens already fetched (success or 404)
  #hasStaticOverlay = false;

  constructor(state, viewer, showToast) {
    this.state = state;
    this.viewer = viewer;
    this.showToast = showToast;
    this.overlay = { building: null, scope: null, generated: null, bars: {} };

    fetch("overlay/viewer_overlay.json")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data || !data.bars) return;
        this.#hasStaticOverlay = true;
        Object.assign(this.overlay, data);
        Object.assign(this.overlay.bars, data.bars);
        this.#showOverlayReady();
        if (this.state.hasModel) this.#onModelLoaded();
      })
      .catch(() => { /* no static overlay served — portfolio overlays can still work */ });

    $("cage-mode").addEventListener("change", (e) => this.applyMode(e.target.value));
    $("btn-share-claude").addEventListener("click", () => this.shareSelection());

    state.addEventListener("model-loaded", () => this.#onModelLoaded());
    state.addEventListener("model-cleared", () => {
      this.#expressToGid = new Map();
      this.#mode = "default";
      $("cage-mode").value = "default";
      this.#renderLegend(new Map());
    });
    state.addEventListener("selection-changed", () => this.#renderSelectionInfo());
  }

  #showOverlayReady() {
    $("tb-cage").hidden = false;
    $("cage-legend").hidden = false;
    const n = Object.keys(this.overlay.bars).length;
    $("cage-legend-info").textContent = this.#hasStaticOverlay
      ? `Overlay: ${this.overlay.building ?? "portfolio"} (${this.overlay.scope ?? "?"}), ${n} bars`
      : `Portfolio overlay: ${n} bars loaded so far`;
  }

  // Files without an HPC building code (e.g. the per-assembly 304854 splits,
  // "1HP_B08VB-2_L07_01.ifc") fall back to their own file stem, so their
  // overlay is overlay/portfolio/overlay_<stem>.json (v1_proposed_ual_304854.py).
  #tokenFromFilename(filename) {
    const m = FILENAME_TOKEN_RE.exec(filename);
    if (m) return m[1].toUpperCase();
    const stem = filename.replace(/^.*[\\/]/, "").replace(/\.ifc$/i, "");
    return stem || null;
  }

  /** Fetches overlay/portfolio/overlay_<TOKEN>.json for any newly-loaded
   * model's building that hasn't been fetched yet, merging its bars into
   * the shared overlay record (additive: cur4/prop4/ewns4 keys only —
   * never touches cur/prop/... from the static overlay). */
  async #loadPortfolioOverlaysForCurrentModels() {
    const tokens = new Set();
    for (const m of this.state.models) {
      const t = this.#tokenFromFilename(m.filename);
      if (t && !this.#portfolioTokensLoaded.has(t)) tokens.add(t);
    }
    if (!tokens.size) return false;
    let any = false;
    await Promise.all([...tokens].map(async (token) => {
      this.#portfolioTokensLoaded.add(token);
      try {
        const r = await fetch(`overlay/portfolio/overlay_${encodeURIComponent(token)}.json`);
        if (!r.ok) return;
        const data = await r.json();
        if (!data || !data.bars) return;
        for (const [gid, rec] of Object.entries(data.bars)) {
          const existing = this.overlay.bars[gid] ?? (this.overlay.bars[gid] = {});
          Object.assign(existing, rec);
        }
        any = true;
      } catch { /* this building has no portfolio overlay yet — stay faded for it */ }
    }));
    return any;
  }

  async #onModelLoaded() {
    this.#expressToGid = new Map();
    for (const [gid, eid] of this.state.globalIdToExpress) this.#expressToGid.set(eid, gid);
    const gotPortfolioData = await this.#loadPortfolioOverlaysForCurrentModels();
    if (gotPortfolioData) this.#showOverlayReady();
    if (Object.keys(this.overlay.bars).length) this.applyMode(this.#mode);
  }

  #record(expressID) {
    if (!this.overlay) return null;
    const gid = this.#expressToGid.get(expressID);
    return gid ? this.overlay.bars[gid] ?? null : null;
  }

  #keyFor(rec, mode) {
    if (!rec) return null;
    switch (mode) {
      // "cur" prefers the HOJ/HLA-era static overlay's own field, falling
      // back to the portfolio overlay's cur4 so the mode works uniformly
      // for buildings that only ever went through the raw-CSV pipeline.
      case "cur": return rec.cur ?? rec.cur4 ?? null;
      case "prop": return rec.prop ?? null;
      case "prop2": return rec.prop2 ?? null;
      case "prop3": return rec.prop3 ?? null;
      case "prop4": return rec.prop4 ?? null;
      case "ewns4": return rec.prop4 == null ? null : (rec.ewns4 || "n/a (non-wall)");
      case "flag": return rec.flag ?? "ok";
      case "flag2": return rec.flag2 ?? "ok";
      case "flag3": return rec.flag3 ?? "ok";
      case "main3": return rec.main3 == null ? null : String(rec.main3);
      case "lvl3": return rec.lvl3 ?? null;
      case "sub": return rec.sub ?? "Other";
      case "reclass": return rec.role1 == null ? null : (rec.rule || "unchanged");
      default: return null;
    }
  }

  #colorFor(mode, key, index) {
    if (mode === "flag" || mode === "flag2" || mode === "flag3") {
      return FLAG_COLORS.get(key) ?? OK_COLOR;
    }
    if (mode === "sub") {
      return { Mesh: 0x4d9de0, Links: 0xe15554, "Anchorage V": 0xe1bc29,
               "Loose Fix": 0x7768ae, Other: 0x999999 }[key] ?? 0x999999;
    }
    if (mode === "main3") {
      return MAIN_BAR_COLORS[key] ?? 0x999999;
    }
    if (mode === "ewns4") {
      return { EW: 0x4d9de0, NS: 0xe1bc29, "n/a (non-wall)": 0x999999 }[key] ?? 0x999999;
    }
    if (mode === "reclass" && key === "unchanged") {
      return RECLASS_UNCHANGED_COLOR;
    }
    // golden-angle hue walk gives well-separated stable colours per group
    const hue = (index * 137.508) % 360;
    return new THREE.Color().setHSL(hue / 360, 0.65, 0.55).getHex();
  }

  #materialFor(mode, key, index) {
    const cacheKey = `${mode}|${key}`;
    let m = this.#matCache.get(cacheKey);
    if (!m) {
      m = new THREE.MeshLambertMaterial({ color: this.#colorFor(mode, key, index), side: THREE.DoubleSide });
      this.#matCache.set(cacheKey, m);
    }
    return m;
  }

  get #faded() {
    if (!this.#fadedMat) {
      this.#fadedMat = new THREE.MeshLambertMaterial({
        color: 0x555a60, side: THREE.DoubleSide, transparent: true, opacity: 0.18, depthWrite: false,
      });
    }
    return this.#fadedMat;
  }

  /** Recolours every mesh for the given mode and rebuilds the legend. */
  applyMode(mode) {
    this.#mode = mode;
    if (!this.state.hasModel) return;

    // stable colour index per group label (sorted => same colour every load)
    const groups = new Map(); // key -> { ids: [], index }
    if (mode !== "default") {
      const keys = new Set();
      for (const eid of this.viewer.meshes.keys()) {
        const k = this.#keyFor(this.#record(eid), mode);
        if (k !== null) keys.add(k);
      }
      [...keys].sort().forEach((k, i) => groups.set(k, { ids: [], index: i }));
    }

    for (const [eid, mesh] of this.viewer.meshes) {
      if (!mesh.userData.origMaterial) mesh.userData.origMaterial = mesh.userData.baseMaterial;
      let mat;
      if (mode === "default") {
        mat = mesh.userData.origMaterial;
      } else {
        const key = this.#keyFor(this.#record(eid), mode);
        if (key === null) {
          mat = this.#faded;
        } else {
          const g = groups.get(key);
          g.ids.push(eid);
          mat = this.#materialFor(mode, key, g.index);
        }
      }
      mesh.userData.baseMaterial = mat;
      if (!this.state.selection.has(eid)) mesh.material = mat;
    }
    this.viewer.applySelection(this.state.selection); // keeps highlight; forces render
    this.#renderLegend(groups);
  }

  #renderLegend(groups) {
    const list = $("cage-legend-list");
    list.textContent = "";
    for (const [key, g] of groups) {
      const li = document.createElement("li");
      const sw = document.createElement("span");
      sw.className = "cage-swatch";
      sw.style.background = `#${this.#colorFor(this.#mode, key, g.index).toString(16).padStart(6, "0")}`;
      const label = document.createElement("span");
      label.className = "cage-label";
      label.textContent = key;
      const count = document.createElement("span");
      count.className = "cage-count";
      count.textContent = g.ids.length;
      li.append(sw, label, count);
      li.title = `Select all ${g.ids.length} elements of ${key}`;
      li.addEventListener("click", () => this.state.setSelection(g.ids));
      list.append(li);
    }
  }

  #renderSelectionInfo() {
    const el = $("cage-selection-info");
    if (!this.overlay || this.state.lastSelected === null) { el.textContent = ""; return; }
    const rec = this.#record(this.state.lastSelected);
    const gid = this.#expressToGid.get(this.state.lastSelected);
    if (!rec) { el.textContent = `${gid ?? "?"}\n(no overlay record — out of scope)`; return; }
    const lines = [gid];
    if (rec.layer != null || rec.sub != null) {
      lines.push(`${rec.layer ?? "?"} · ${rec.sub ?? "?"}${rec.flag ? ` · ${rec.flag}` : ""}`);
    }
    const curVal = rec.cur ?? rec.cur4;
    if (curVal != null) lines.push(`current: ${curVal}`);
    if (rec.prop != null) lines.push(`proposed (V1): ${rec.prop}`);
    if (rec.prop2 != null) lines.push(`proposed (V2, free-form): ${rec.prop2}${rec.flag2 ? ` · ${rec.flag2}` : ""}`);
    if (rec.prop3 != null) {
      lines.push(`proposed (V3, UAL-free geometric): ${rec.prop3}${rec.flag3 ? ` · ${rec.flag3}` : ""}`
        + ` · Main Bar: ${rec.main3 == null ? "?" : rec.main3 ? "Yes" : "No"}`
        + (rec.lvl3 != null ? ` · level ${rec.lvl3}` : ""));
    }
    if (rec.prop4 != null) {
      lines.push(`New Proposed UAL V1 (portfolio, 2026-07-27): ${rec.prop4}`
        + (rec.ewns4 ? ` · ${rec.ewns4}` : ""));
    }
    if (rec.role1 != null) {
      lines.push(rec.role1 === rec.role2
        ? `role: ${rec.role1} (unchanged)`
        : `role: ${rec.role1} -> ${rec.role2}  [${rec.rule}]`);
    }
    el.textContent = lines.join("\n");
  }

  /** Sends the visible selection (what the user is actually looking at) to Claude. */
  async shareSelection() {
    if (!this.state.hasModel) return;
    const ids = [...this.state.selection].filter((id) => !this.state.hidden.has(id));
    if (!ids.length) {
      this.showToast("Nothing selected — select some bars first.", { warn: true });
      return;
    }
    const bars = ids.map((eid) => {
      const gid = this.#expressToGid.get(eid);
      return { gid, ...(this.overlay ? this.overlay.bars[gid] ?? {} : {}) };
    });
    const payload = {
      file: this.state.filename,
      when: new Date().toISOString(),
      colorMode: this.#mode,
      hiddenCount: this.state.hidden.size,
      selectedVisible: bars.length,
      bars,
    };
    try {
      const res = await fetch("/claude-selection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.showToast(`Shared ${bars.length} bar(s) with Claude — claude_selection.json written.`);
    } catch {
      // static server (no POST): download instead so the file can be saved manually
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "claude_selection.json";
      a.click();
      URL.revokeObjectURL(a.href);
      this.showToast("Bridge server not running — downloaded claude_selection.json instead (run: node bridge.mjs).", { warn: true });
    }
  }
}
