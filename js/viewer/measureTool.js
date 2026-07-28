/**
 * Point-to-point distance measurement (Navisworks-style). While active, two
 * clicks on the model surface place markers and draw a line between them;
 * the distance (plus per-axis deltas) is reported through a callback so the
 * caller can position an HTML label — three.js has no built-in text overlay.
 *
 * Owns its own pointer listeners (capture phase, gated on `active`) rather
 * than sharing picking.js's — it needs plain click detection only, and
 * keeping it separate means picking.js doesn't need to know this tool
 * exists. Mutual exclusion with normal selection is via state.mode: while
 * active this tool puts state into "measure" mode, which picking.js checks.
 *
 * Distances are the model's raw coordinate units. Real-world IFC files
 * overwhelmingly declare project units in metres, so the label reads "m";
 * this is a labelling assumption, not a unit conversion (no IfcUnitAssignment
 * parsing) — flagged here since it's the one place that could be wrong for
 * an unusual source file.
 */
import * as THREE from "three";

const CLICK_TOLERANCE_PX = 5;
const MEASURE_COLOR = 0xffb703;

export class MeasureTool {
  #active = false;
  #points = [];   // THREE.Vector3[], length 0..2
  #markers = [];  // THREE.Mesh[]
  #line = null;   // THREE.Line | null
  #down = null;   // { x, y } while a pointerdown is pending click-vs-drag resolution

  constructor(viewer, state, onLabel) {
    this.viewer = viewer;
    this.state = state;
    this.onLabel = onLabel;
    this.group = new THREE.Group();
    viewer.scene.add(this.group);

    const dom = viewer.renderer.domElement;
    dom.addEventListener("pointerdown", (e) => {
      if (!this.#active || e.button !== 0) return;
      this.#down = { x: e.clientX, y: e.clientY };
    }, true);
    dom.addEventListener("pointerup", (e) => {
      if (!this.#active || e.button !== 0 || !this.#down) return;
      const moved = Math.abs(e.clientX - this.#down.x) > CLICK_TOLERANCE_PX
        || Math.abs(e.clientY - this.#down.y) > CLICK_TOLERANCE_PX;
      this.#down = null;
      if (moved) return; // orbit/pan drag, not a measure click
      const point = viewer.pickPoint(e.clientX, e.clientY);
      if (point) this.#addPoint(point);
    }, true);

    // Keep the label anchored over its 3D midpoint as the camera moves.
    viewer.controls.addEventListener("change", () => this.#updateLabel());
    window.addEventListener("resize", () => this.#updateLabel());
  }

  get active() { return this.#active; }

  /** Turns measure mode on/off. Turning off (or on) always starts fresh. */
  setActive(active) {
    if (this.#active === active) return;
    this.#active = active;
    this.state.setMode(active ? "measure" : "select");
    this.clear();
  }

  #addPoint(point) {
    if (this.#points.length === 2) this.clear();
    this.#points.push(point.clone());

    const marker = new THREE.Mesh(
      new THREE.SphereGeometry(Math.max(this.viewer.modelRadius * 0.004, 0.02), 12, 12),
      new THREE.MeshBasicMaterial({ color: MEASURE_COLOR, depthTest: false }),
    );
    marker.renderOrder = 999;
    marker.position.copy(point);
    this.group.add(marker);
    this.#markers.push(marker);

    if (this.#points.length === 2) {
      const geometry = new THREE.BufferGeometry().setFromPoints(this.#points);
      this.#line = new THREE.Line(geometry, new THREE.LineBasicMaterial({ color: MEASURE_COLOR, depthTest: false }));
      this.#line.renderOrder = 999;
      this.group.add(this.#line);
    }
    this.#updateLabel();
    this.viewer.requestRender();
  }

  #updateLabel() {
    if (this.#points.length !== 2) {
      this.onLabel?.(null, null);
      return;
    }
    const [a, b] = this.#points;
    const distance = a.distanceTo(b);
    const mid = a.clone().add(b).multiplyScalar(0.5);
    const screen = this.viewer.worldToScreen(mid);
    if (screen.behind) {
      this.onLabel?.(null, null);
      return;
    }
    const d = b.clone().sub(a);
    const text = `${distance.toFixed(3)} m  (ΔX ${Math.abs(d.x).toFixed(3)}, ΔY ${Math.abs(d.y).toFixed(3)}, ΔZ ${Math.abs(d.z).toFixed(3)})`;
    this.onLabel?.(text, screen);
  }

  /** Removes the current measurement (0, 1 or 2 points) but stays active. */
  clear() {
    for (const m of this.#markers) { m.geometry.dispose(); m.material.dispose(); this.group.remove(m); }
    this.#markers = [];
    if (this.#line) {
      this.#line.geometry.dispose();
      this.#line.material.dispose();
      this.group.remove(this.#line);
      this.#line = null;
    }
    this.#points = [];
    this.#down = null;
    this.onLabel?.(null, null);
    this.viewer.requestRender();
  }
}
