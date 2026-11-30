/**
 * Application bootstrap and wiring. Owns no domain logic — it connects the
 * loader, property index, viewer, panels, storage and exporter together and
 * exposes window.ifcModel for console debugging and automated tests.
 */
import { initIfcApi, openModel, buildMeshes } from "./ifc/modelLoader.js";
import { buildPropertyIndex } from "./ifc/propertyIndex.js";
import { buildExport, downloadExport } from "./ifc/exporter.js";
import { AppState } from "./state.js";
import { Viewer } from "./viewer/viewer.js";
import { attachPicking } from "./viewer/picking.js";
import { MeasureTool } from "./viewer/measureTool.js";
import { FilterPanel } from "./ui/filterPanel.js";
import { PropertiesPanel } from "./ui/propertiesPanel.js";
import { CageStudio } from "./ui/cageStudio.js";
import { ClipPanel } from "./ui/clipPanel.js";
import { DataLinkPanel } from "./ui/dataLink.js";
import { makePanelsResizable } from "./ui/panelResize.js";
import { loadAllArmf } from "./storage.js";

const $ = (id) => document.getElementById(id);

const state = new AppState();
const viewer = new Viewer($("viewport"));
new FilterPanel(state);
new PropertiesPanel(state);
attachPicking(viewer, state, $("marquee"));
new CageStudio(state, viewer, (msg, opts) => showToast(msg, opts));
new ClipPanel(state, viewer);
const measureTool = new MeasureTool(viewer, state, (text, screen) => updateMeasureLabel(text, screen));

// Debug/inspection handle (also used by the automated smoke test). Defined
// once with live getters so it can never go stale across model reloads.
window.ifcModel = {
  state,
  viewer,
  dataLink: new DataLinkPanel(state, (msg, opts) => showToast(msg, opts)),
  get api() { return state.api; },
  get modelID() { return state.modelID; },
  get filename() { return state.filename; },
  get elements() { return state.elements; },
  get globalIdToExpress() { return state.globalIdToExpress; },
  get filterIndex() { return state.filterIndex; },
  selection: () => [...state.selection],
  hidden: () => [...state.hidden],
};

makePanelsResizable(); // after DataLinkPanel has created #dl-panel

// Non-blocking success/notice feedback (auto-dismisses; aria-live announces it).
let toastTimer = null;
function showToast(message, { warn = false } = {}) {
  const toast = $("toast");
  toast.textContent = message;
  toast.classList.toggle("warn", warn);
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4000);
}

const MODEL_BUTTONS = [
  "btn-hide", "btn-hide-unselected", "btn-unhide-selected", "btn-unhide-all",
  "btn-view-top", "btn-view-bottom", "btn-view-left", "btn-view-right",
  "btn-view-front", "btn-view-back", "btn-view-iso", "btn-projection", "btn-export",
  "btn-measure",
];

// ---------- status bar ----------

function updateStatus() {
  $("status-file").textContent = !state.hasModel ? "No model loaded"
    : state.models.length === 1 ? state.filename
    : `${state.filename} (+${state.models.length - 1} more)`;
  $("status-elements").textContent = state.hasModel ? `${state.elements.size} elements` : "";
  $("status-selected").textContent = state.selection.size ? `${state.selection.size} selected` : "";
  $("status-hidden").textContent = state.hidden.size ? `${state.hidden.size} hidden` : "";
}

state.addEventListener("selection-changed", () => {
  viewer.applySelection(state.selection);
  updateStatus();
});
state.addEventListener("visibility-changed", () => {
  viewer.applyVisibility(state.hidden);
  updateStatus();
});
state.addEventListener("model-loaded", updateStatus);
state.addEventListener("model-cleared", () => {
  updateStatus();
  if (measureTool.active) {
    measureTool.setActive(false);
    $("btn-measure").classList.remove("active");
  }
});

// ---------- measure tool ----------

function updateMeasureLabel(text, screen) {
  const label = $("measure-label");
  if (!text || !screen) { label.hidden = true; return; }
  const wrapRect = $("viewport-wrap").getBoundingClientRect();
  label.style.left = `${screen.x - wrapRect.left}px`;
  label.style.top = `${screen.y - wrapRect.top}px`;
  label.textContent = text;
  label.hidden = false;
}

$("btn-measure").addEventListener("click", (e) => {
  measureTool.setActive(!measureTool.active);
  e.target.classList.toggle("active", measureTool.active);
});
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && measureTool.active) measureTool.clear();
});

// ---------- loading ----------

const apiReady = initIfcApi().then((api) => { state.api = api; });

// Monotonic token: a newer load supersedes any in-flight one, so overlapping
// drops can't finish out of order or fight over shared state.
let loadToken = 0;

// Express-ID namespace per model, and the shared scene origin — both live for
// the lifetime of a scene (reset on replace-load / clear).
// Each model's offset starts past the previous model's REAL max express ID — a
// fixed 10M step collided on split files that keep the parent model's IDs
// (e.g. per-assembly IFCs cut from a 23M-line model: ids up to 15.2M).
let nextIdOffset = 0;
const coordState = { offset: null };

/** Loads one or more IFC files. add=false replaces the scene; add=true stacks
    the new models into it (multiple levels of the same site line up because
    every model shares one coordinate origin — see modelLoader.js). */
async function loadFiles(files, { add = false } = {}) {
  files = [...files];
  if (!files.length) return;
  const token = ++loadToken;
  const loading = $("loading");
  loading.hidden = false;

  let modelID = -1;
  try {
    await apiReady;
    const api = state.api;
    if (!add) nextIdOffset = 0; // also after a failed/superseded first load
    if (!add && state.hasModel) {
      state.clearModel();
      viewer.clearModel();
      coordState.offset = null;
    }
    for (const [i, file] of files.entries()) {
      $("loading-text").textContent =
        files.length > 1 ? `Loading ${file.name} (${i + 1}/${files.length})…` : `Loading ${file.name}…`;
      const buffer = new Uint8Array(await file.arrayBuffer());
      if (token !== loadToken) return; // superseded by a newer load
      modelID = openModel(api, buffer.slice()); // keep `buffer` pristine for export
      const idOffset = nextIdOffset;
      nextIdOffset = idOffset + api.GetMaxExpressID(modelID) + 1;
      const { meshes, bbox } = buildMeshes(api, modelID, viewer.materials, idOffset, coordState);
      const { elements, globalIdToExpress, filterIndex } =
        buildPropertyIndex(api, modelID, [...meshes.keys()], idOffset);
      if (token !== loadToken) { // superseded mid-parse — discard this model
        api.CloseModel(modelID);
        return;
      }
      state.addModel({
        modelID, filename: file.name, originalBuffer: buffer, idOffset,
        elements, globalIdToExpress, filterIndex,
      });
      viewer.addModel(meshes, bbox);
      modelID = -1; // ownership transferred to state
    }

    for (const id of MODEL_BUTTONS) $(id).disabled = false;
    // SZC-ARMF export writes into ONE source file — multi-model scenes are view-only
    const multi = state.models.length > 1;
    $("btn-export").disabled = multi;
    $("btn-export").title = multi
      ? "Export works on a single loaded model — SZC-ARMF psets are written into one source IFC"
      : "Export IFC with SZC-ARMF property sets";
    $("dropzone").classList.add("hidden");
    console.log(`Loaded ${state.models.length} model(s): ${state.elements.size} elements, ${state.filterIndex.size} property sets (window.ifcModel available)`);
  } catch (err) {
    if (modelID !== -1) {
      try { state.api.CloseModel(modelID); } catch { /* already closed */ }
    }
    console.error("Failed to load IFC:", err);
    alert(`Failed to load IFC file:\n${err.message ?? err}`);
  } finally {
    if (token === loadToken) loading.hidden = true;
  }
}

$("file-input").addEventListener("change", (e) => {
  if (e.target.files.length) loadFiles(e.target.files);
  e.target.value = ""; // allow re-loading the same file
});
$("file-input-add").addEventListener("change", (e) => {
  if (e.target.files.length) loadFiles(e.target.files, { add: state.hasModel });
  e.target.value = "";
});

// Drag & drop — listen on the whole window so drops work after the initial
// dropzone overlay is hidden.
const dropzone = $("dropzone");
window.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.remove("hidden");
  dropzone.classList.add("dragover");
});
window.addEventListener("dragleave", (e) => {
  if (e.relatedTarget === null) {
    dropzone.classList.remove("dragover");
    if (state.hasModel) dropzone.classList.add("hidden");
  }
});
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("dragover");
  if (state.hasModel) dropzone.classList.add("hidden");
  const files = [...e.dataTransfer.files].filter((f) => /\.ifc$/i.test(f.name));
  // Shift+drop stacks onto the current scene; a plain drop replaces it
  if (files.length) loadFiles(files, { add: e.shiftKey && state.hasModel });
});

// ---------- toolbar ----------

$("btn-hide").addEventListener("click", () => state.hideSelected());
$("btn-hide-unselected").addEventListener("click", () => state.hideUnselected());
$("btn-unhide-selected").addEventListener("click", () => state.unhideSelected());
$("btn-unhide-all").addEventListener("click", () => state.unhideAll());

for (const name of ["top", "bottom", "left", "right", "front", "back", "iso"]) {
  $(`btn-view-${name}`).addEventListener("click", () => viewer.setStandardView(name));
}
$("btn-projection").addEventListener("click", (e) => {
  e.target.textContent = viewer.toggleProjection();
});

$("btn-export").addEventListener("click", () => {
  try {
    if (!state.hasModel) return;
    const armfByGid = loadAllArmf(state.filename);
    const { bytes, psetsWritten, skipped } =
      buildExport(state.api, state.originalBuffer, armfByGid, state.globalIdToExpress);
    const name = downloadExport(bytes, state.filename);
    if (skipped.length) console.warn("Export: GlobalIds not found in model:", skipped);
    console.log(`Exported ${name}: ${psetsWritten} SZC-ARMF property set(s) written`);
    if (psetsWritten) {
      showToast(`Exported ${name} — SZC-ARMF written to ${psetsWritten} element${psetsWritten === 1 ? "" : "s"}`);
    } else {
      showToast("Exported without SZC-ARMF data — fill in the SZC-ARMF tab (Module and Value) for at least one element first.", { warn: true });
    }
  } catch (err) {
    console.error("Export failed:", err);
    alert(`Export failed:\n${err.message ?? err}`);
  }
});
