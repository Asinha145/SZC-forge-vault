/**
 * Tekla-style axis-aligned section/clip planes: three independent X/Y/Z
 * toggles, each with a slider that moves the cut through the model and a
 * flip button that swaps which half is clipped away. All three can be on
 * at once (their half-spaces intersect). Purely visual — viewer.js applies
 * the same planes to raycasting (pick/pickPoint/elementsInRect), so
 * selection and the measure tool never touch geometry that's clipped away.
 *
 * Sliders are re-ranged (not reset) when the scene's bounding box grows via
 * "+ Add", so an in-progress cut through a multi-model scene keeps its
 * position; "model-cleared" (replace-load) resets everything.
 */
const AXES = ["x", "y", "z"];

export class ClipPanel {
  #flip = { x: false, y: false, z: false };
  #els = {};

  constructor(state, viewer) {
    this.viewer = viewer;
    for (const axis of AXES) {
      const toggle = document.getElementById(`btn-clip-${axis}`);
      const slider = document.getElementById(`clip-slider-${axis}`);
      const flip = document.getElementById(`btn-clip-${axis}-flip`);
      this.#els[axis] = { toggle, slider, flip };
      toggle.addEventListener("click", () => this.#toggle(axis));
      slider.addEventListener("input", () => this.#apply(axis));
      flip.addEventListener("click", () => {
        this.#flip[axis] = !this.#flip[axis];
        flip.classList.toggle("active", this.#flip[axis]);
        this.#apply(axis);
      });
    }
    // main.js fires "model-loaded" (via state.addModel) before it calls
    // viewer.addModel() — deferred to a microtask so sceneBBox is populated
    // by the time we read it, without reordering main.js's existing wiring.
    state.addEventListener("model-loaded", () => queueMicrotask(() => this.#onModelLoaded()));
    state.addEventListener("model-cleared", () => this.#reset());
  }

  #onModelLoaded() {
    for (const axis of AXES) {
      const { toggle, slider } = this.#els[axis];
      toggle.disabled = false;
      const { min, max } = this.viewer.getClipRange(axis);
      const wasActive = toggle.classList.contains("active");
      slider.min = String(min);
      slider.max = String(max);
      slider.step = String(Math.max((max - min) / 200, 0.001));
      slider.value = String(wasActive ? Math.min(Math.max(Number(slider.value), min), max) : (min + max) / 2);
      if (wasActive) this.#apply(axis);
    }
  }

  #toggle(axis) {
    const { toggle, slider, flip } = this.#els[axis];
    const active = !toggle.classList.contains("active");
    toggle.classList.toggle("active", active);
    slider.hidden = !active;
    flip.hidden = !active;
    if (active) this.#apply(axis);
    else this.viewer.setClipPlane(axis, false);
  }

  #apply(axis) {
    const { slider } = this.#els[axis];
    this.viewer.setClipPlane(axis, true, Number(slider.value), this.#flip[axis]);
  }

  #reset() {
    for (const axis of AXES) {
      const { toggle, slider, flip } = this.#els[axis];
      toggle.classList.remove("active");
      toggle.disabled = true;
      slider.hidden = true;
      flip.hidden = true;
      flip.classList.remove("active");
      this.#flip[axis] = false;
      this.viewer.setClipPlane(axis, false);
    }
  }
}
