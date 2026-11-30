/**
 * Central application state: the loaded model's data plus selection and
 * visibility sets. All mutations go through methods that emit events, so the
 * viewer and UI panels stay in sync without referencing each other.
 *
 * Events dispatched (on the instance, an EventTarget) — listeners read the
 * current state directly off the instance, events carry no payload:
 *   "model-loaded", "model-cleared", "selection-changed", "visibility-changed",
 *   "mode-changed"
 */
export class AppState extends EventTarget {
  constructor() {
    super();
    this.mode = "select";     // "select" | "measure" — gates viewport click handling
    this.api = null;          // web-ifc IfcAPI instance
    this.models = [];         // [{ modelID, filename, originalBuffer, idOffset }] in load order
    this.modelID = -1;        // first model's ID (single-model consumers: export)
    this.filename = null;     // FIRST model's file name (persistence + export key)
    this.originalBuffer = null; // pristine Uint8Array of the FIRST loaded file
    this.elements = new Map();  // expressID (offset) -> element info, merged over models
    this.globalIdToExpress = new Map();
    this.filterIndex = new Map(); // psetName -> propName -> valueStr -> Set<expressID>
    this.selection = new Set();   // expressIDs
    this.hidden = new Set();      // expressIDs
    this.lastSelected = null;     // expressID whose properties are displayed
  }

  get hasModel() { return this.models.length > 0; }

  /** Switches the viewport interaction mode ("select" | "measure"). Tools
      that take over click handling (e.g. the measure tool) set this so
      picking.js's normal click-to-select is suspended while they're active. */
  setMode(mode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.dispatchEvent(new Event("mode-changed"));
  }

  clearModel() {
    for (const m of this.models) {
      try { this.api.CloseModel(m.modelID); } catch { /* already closed */ }
    }
    this.models = [];
    this.modelID = -1;
    this.filename = null;
    this.originalBuffer = null;
    this.elements = new Map();
    this.globalIdToExpress = new Map();
    this.filterIndex = new Map();
    this.selection = new Set();
    this.hidden = new Set();
    this.lastSelected = null;
    this.dispatchEvent(new Event("model-cleared"));
  }

  /** Appends one loaded model; index maps arrive pre-offset and are merged. */
  addModel({ modelID, filename, originalBuffer, idOffset = 0, elements, globalIdToExpress, filterIndex }) {
    this.models.push({ modelID, filename, originalBuffer, idOffset });
    if (this.models.length === 1) {
      this.modelID = modelID;
      this.filename = filename;
      this.originalBuffer = originalBuffer;
    }
    for (const [k, v] of elements) this.elements.set(k, v);
    for (const [k, v] of globalIdToExpress) this.globalIdToExpress.set(k, v);
    for (const [pset, props] of filterIndex) {
      let propIndex = this.filterIndex.get(pset);
      if (!propIndex) { propIndex = new Map(); this.filterIndex.set(pset, propIndex); }
      for (const [prop, values] of props) {
        let valueIndex = propIndex.get(prop);
        if (!valueIndex) { valueIndex = new Map(); propIndex.set(prop, valueIndex); }
        for (const [value, ids] of values) {
          let set = valueIndex.get(value);
          if (!set) { set = new Set(); valueIndex.set(value, set); }
          for (const id of ids) set.add(id);
        }
      }
    }
    this.dispatchEvent(new Event("model-loaded"));
  }

  // ---------- selection ----------

  #emitSelection() {
    this.dispatchEvent(new Event("selection-changed"));
  }

  setSelection(ids) {
    this.selection = new Set(ids);
    this.lastSelected = ids.length ? ids[ids.length - 1] : null;
    this.#emitSelection();
  }

  addToSelection(ids) {
    for (const id of ids) this.selection.add(id);
    if (ids.length) this.lastSelected = ids[ids.length - 1];
    this.#emitSelection();
  }

  /** Ctrl+click semantics: add if absent, remove if present. */
  toggleSelection(id) {
    if (this.selection.has(id)) {
      this.selection.delete(id);
      if (this.lastSelected === id) {
        this.lastSelected = this.selection.size ? [...this.selection].at(-1) : null;
      }
    } else {
      this.selection.add(id);
      this.lastSelected = id;
    }
    this.#emitSelection();
  }

  clearSelection() {
    if (!this.selection.size) return;
    this.selection = new Set();
    this.lastSelected = null;
    this.#emitSelection();
  }

  // ---------- visibility ----------

  #emitVisibility() {
    this.dispatchEvent(new Event("visibility-changed"));
  }

  hideSelected() {
    for (const id of this.selection) this.hidden.add(id);
    this.#emitVisibility();
  }

  hideUnselected() {
    for (const id of this.elements.keys()) {
      if (!this.selection.has(id)) this.hidden.add(id);
    }
    this.#emitVisibility();
  }

  unhideSelected() {
    for (const id of this.selection) this.hidden.delete(id);
    this.#emitVisibility();
  }

  unhideAll() {
    this.hidden = new Set();
    this.#emitVisibility();
  }
}
