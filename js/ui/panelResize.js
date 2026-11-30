/**
 * Drag handles that resize the side panels and the bottom Data Link panel.
 * Drag to resize, double-click a handle to restore the default size.
 * Sizes are remembered per browser (localStorage, best effort). The 3D view
 * follows automatically — Viewer observes its container with a ResizeObserver.
 */
const KEY = "panel-size::";

export function makePanelsResizable() {
  injectCss();
  addHandle("left-panel", "x", +1, "afterend");     // drag right = wider
  addHandle("right-panel", "x", -1, "beforebegin"); // drag left = wider
  addHandle("dl-panel", "y", -1, "beforebegin");    // drag up = taller
}

function addHandle(panelId, axis, sign, where) {
  const panel = document.getElementById(panelId);
  if (!panel) return;
  const prop = axis === "x" ? "width" : "flexBasis";
  const saved = load(panelId);
  if (saved) apply(panel, prop, clamp(axis, saved)); // window may be smaller than when saved

  const handle = document.createElement("div");
  handle.className = `rz-handle rz-${axis}`;
  handle.title = "Drag to resize · double-click to reset";
  panel.insertAdjacentElement(where, handle);

  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const rect = panel.getBoundingClientRect();
    const start = axis === "x" ? e.clientX : e.clientY;
    const startSize = axis === "x" ? rect.width : rect.height;
    document.body.classList.add("rz-dragging");
    const move = (ev) => {
      const delta = (axis === "x" ? ev.clientX : ev.clientY) - start;
      apply(panel, prop, clamp(axis, startSize + sign * delta));
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      document.body.classList.remove("rz-dragging");
      save(panelId, axis === "x" ? panel.getBoundingClientRect().width : panel.getBoundingClientRect().height);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  });
  handle.addEventListener("dblclick", () => {
    panel.style[prop] = "";
    try { localStorage.removeItem(KEY + panelId); } catch { /* storage unavailable */ }
  });
}

function clamp(axis, size) {
  // 40% each, so both side panels at max still leave the 3D view 20% of the width
  const max = axis === "x" ? window.innerWidth * 0.4 : window.innerHeight - 220;
  return Math.round(Math.max(axis === "x" ? 160 : 120, Math.min(max, size)));
}

function apply(panel, prop, px) { panel.style[prop] = `${px}px`; }

function load(id) {
  try { return Number(localStorage.getItem(KEY + id)) || null; } catch { return null; }
}
function save(id, px) {
  try { localStorage.setItem(KEY + id, String(Math.round(px))); } catch { /* storage unavailable */ }
}

function injectCss() {
  const style = document.createElement("style");
  style.textContent = `
.rz-handle { flex: 0 0 5px; background: var(--border); opacity: 0.5; transition: opacity 120ms, background-color 120ms; z-index: 5; touch-action: none; }
.rz-handle:hover, .rz-dragging .rz-handle:active { opacity: 1; background: var(--accent); }
.rz-x { cursor: col-resize; }
.rz-y { cursor: row-resize; }
.rz-y:has(+ #dl-panel[hidden]) { display: none; }
body.rz-dragging, body.rz-dragging * { user-select: none !important; }
body.rz-dragging { cursor: grabbing; }`;
  document.head.appendChild(style);
}
