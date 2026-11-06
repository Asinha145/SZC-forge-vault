/**
 * three.js scene, cameras, controls and per-element display state.
 *
 * - IFC is Z-up, so camera.up is +Z (except plan views, where the up vector
 *   must not be parallel to the view direction).
 * - Perspective and orthographic cameras coexist; toggling swaps which one
 *   the single OrbitControls instance drives, syncing position/target/size
 *   (accumulated orthographic zoom converts back into camera distance).
 * - Selection highlight = material swap to one shared "selected" material;
 *   hide = mesh.visible. Both are applied as deltas against the previous
 *   sets, so a one-element change touches one mesh — no geometry rebuilds.
 * - Rendering is on-demand: frames are drawn only after camera movement or
 *   a display-state change, so an idle tab does no GPU work.
 */
import * as THREE from "three";
import { OrbitControls } from "../../lib/OrbitControls.js";

const ISO_DIR = new THREE.Vector3(1, -1, 1).normalize();

const VIEW_DIRS = {
  top: { dir: new THREE.Vector3(0, 0, 1), up: new THREE.Vector3(0, 1, 0) },
  bottom: { dir: new THREE.Vector3(0, 0, -1), up: new THREE.Vector3(0, 1, 0) },
  left: { dir: new THREE.Vector3(-1, 0, 0), up: new THREE.Vector3(0, 0, 1) },
  right: { dir: new THREE.Vector3(1, 0, 0), up: new THREE.Vector3(0, 0, 1) },
  front: { dir: new THREE.Vector3(0, -1, 0), up: new THREE.Vector3(0, 0, 1) },
  back: { dir: new THREE.Vector3(0, 1, 0), up: new THREE.Vector3(0, 0, 1) },
  iso: { dir: ISO_DIR, up: new THREE.Vector3(0, 0, 1) },
};

export class Viewer {
  #prevSelected = new Set();
  #prevHidden = new Set();
  #needsRender = true;
  #clipPlaneObjs = { x: null, y: null, z: null }; // axis -> THREE.Plane | null

  constructor(container) {
    this.container = container;
    this.meshes = new Map(); // expressID -> THREE.Mesh
    this.modelCenter = new THREE.Vector3();
    this.modelRadius = 10;
    this.clipPlanes = []; // active THREE.Plane[], also assigned to renderer.clippingPlanes

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x1e2126);

    this.materials = {
      baseOpaque: new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }),
      baseTransparent: new THREE.MeshLambertMaterial({
        vertexColors: true, side: THREE.DoubleSide,
        transparent: true, opacity: 0.45, depthWrite: false,
      }),
      selected: new THREE.MeshLambertMaterial({
        color: 0x2f8ef7, emissive: 0x2f8ef7, emissiveIntensity: 0.5, side: THREE.DoubleSide,
      }),
    };

    const w = container.clientWidth || 1, h = container.clientHeight || 1;
    this.perspCamera = new THREE.PerspectiveCamera(50, w / h, 0.01, 10000);
    this.orthoCamera = new THREE.OrthographicCamera(-10, 10, 10, -10, -10000, 10000);
    this.perspCamera.up.set(0, 0, 1);
    this.orthoCamera.up.set(0, 0, 1);
    this.camera = this.perspCamera;

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.setSize(w, h);
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = false;
    this.controls.addEventListener("change", () => { this.#needsRender = true; });

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 1.0));
    const dir1 = new THREE.DirectionalLight(0xffffff, 1.2);
    dir1.position.set(1, -1, 2);
    const dir2 = new THREE.DirectionalLight(0xffffff, 0.5);
    dir2.position.set(-1, 1, -0.5);
    this.scene.add(dir1, dir2);

    this.modelGroup = new THREE.Group();
    this.scene.add(this.modelGroup);

    this.raycaster = new THREE.Raycaster();

    new ResizeObserver(() => this.#onResize()).observe(container);

    const animate = () => {
      requestAnimationFrame(animate);
      this.controls.update();
      if (this.#needsRender) {
        this.#needsRender = false;
        this.renderer.render(this.scene, this.camera);
      }
    };
    animate();
  }

  get isOrthographic() { return this.camera === this.orthoCamera; }

  #onResize() {
    const w = this.container.clientWidth || 1, h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h);
    this.perspCamera.aspect = w / h;
    this.perspCamera.updateProjectionMatrix();
    this.#fitOrthoFrustum();
    this.#needsRender = true;
  }

  // ---------- model ----------

  setModel(meshes, bbox) {
    this.clearModel();
    this.addModel(meshes, bbox);
  }

  /** Merges another model's meshes into the scene, growing the fit sphere.
      The camera refits only when the scene was empty (first model). */
  addModel(meshes, bbox) {
    const wasEmpty = this.meshes.size === 0;
    for (const [id, mesh] of meshes) {
      this.meshes.set(id, mesh);
      this.modelGroup.add(mesh);
    }
    this.sceneBBox = wasEmpty ? bbox.clone() : this.sceneBBox.union(bbox);
    this.sceneBBox.getCenter(this.modelCenter);
    this.modelRadius = Math.max(this.sceneBBox.getSize(new THREE.Vector3()).length() / 2, 0.1);
    if (wasEmpty) this.setStandardView("iso");
    this.#needsRender = true;
  }

  clearModel() {
    for (const mesh of this.meshes.values()) {
      this.modelGroup.remove(mesh);
      mesh.geometry.dispose();
    }
    this.meshes = new Map();
    this.sceneBBox = null;
    this.#prevSelected = new Set();
    this.#prevHidden = new Set();
    this.#clipPlaneObjs = { x: null, y: null, z: null };
    this.clipPlanes = [];
    this.renderer.clippingPlanes = this.clipPlanes;
    this.#needsRender = true;
  }

  // ---------- cameras / views ----------

  #fitDistance() {
    return (this.modelRadius / Math.tan(THREE.MathUtils.degToRad(this.perspCamera.fov / 2))) * 1.2;
  }

  #fitOrthoFrustum() {
    const w = this.container.clientWidth || 1, h = this.container.clientHeight || 1;
    const aspect = w / h;
    const dist = this.camera.position.distanceTo(this.controls.target);
    const halfH = Math.max(dist * Math.tan(THREE.MathUtils.degToRad(this.perspCamera.fov / 2)), 0.01);
    this.orthoCamera.top = halfH;
    this.orthoCamera.bottom = -halfH;
    this.orthoCamera.left = -halfH * aspect;
    this.orthoCamera.right = halfH * aspect;
    this.orthoCamera.zoom = this.isOrthographic ? this.orthoCamera.zoom : 1;
    this.orthoCamera.updateProjectionMatrix();
  }

  setStandardView(name) {
    const view = VIEW_DIRS[name];
    if (!view) return;
    const dist = this.#fitDistance();
    const pos = this.modelCenter.clone().addScaledVector(view.dir, dist);
    for (const cam of [this.perspCamera, this.orthoCamera]) {
      cam.up.copy(view.up);
      cam.position.copy(pos);
      cam.lookAt(this.modelCenter);
    }
    this.controls.target.copy(this.modelCenter);
    this.orthoCamera.zoom = 1;
    this.#fitOrthoFrustum();
    this.controls.update();
    this.#needsRender = true;
  }

  /**
   * Swaps perspective <-> orthographic, preserving position, target and the
   * effective zoom level. OrbitControls dollies the ortho camera via
   * camera.zoom (not position), so that zoom is folded back into camera
   * distance when returning to perspective.
   */
  toggleProjection() {
    const from = this.camera;
    const to = this.isOrthographic ? this.perspCamera : this.orthoCamera;
    to.position.copy(from.position);
    to.up.copy(from.up);
    if (this.isOrthographic) {
      // ortho -> persp: convert accumulated ortho zoom into camera distance
      const dir = from.position.clone().sub(this.controls.target);
      const dist = dir.length() / (this.orthoCamera.zoom || 1);
      to.position.copy(this.controls.target).addScaledVector(dir.normalize(), dist);
    }
    this.camera = to;
    if (this.isOrthographic) {
      this.orthoCamera.zoom = 1;
      this.#fitOrthoFrustum();
    } else {
      this.perspCamera.updateProjectionMatrix();
    }
    this.controls.object = to;
    this.controls.update();
    this.#needsRender = true;
    return this.isOrthographic ? "Orthographic" : "Perspective";
  }

  // ---------- display state ----------

  /** Applies selection as a delta against the previous set — O(changed). */
  applySelection(selection) {
    for (const id of this.#prevSelected) {
      if (selection.has(id)) continue;
      const mesh = this.meshes.get(id);
      if (mesh) mesh.material = mesh.userData.baseMaterial;
    }
    for (const id of selection) {
      if (this.#prevSelected.has(id)) continue;
      const mesh = this.meshes.get(id);
      if (mesh) mesh.material = this.materials.selected;
    }
    this.#prevSelected = new Set(selection);
    this.#needsRender = true;
  }

  /** Applies visibility as a delta against the previous set — O(changed). */
  applyVisibility(hidden) {
    for (const id of this.#prevHidden) {
      if (hidden.has(id)) continue;
      const mesh = this.meshes.get(id);
      if (mesh) mesh.visible = true;
    }
    for (const id of hidden) {
      if (this.#prevHidden.has(id)) continue;
      const mesh = this.meshes.get(id);
      if (mesh) mesh.visible = false;
    }
    this.#prevHidden = new Set(hidden);
    this.#needsRender = true;
  }

  // ---------- clip planes ----------

  /** World-space [min, max] extent of the loaded scene along one axis, for
      sizing a clip slider. Falls back to a small fixed range if no model is
      loaded (the UI disables the slider in that case anyway). */
  getClipRange(axis) {
    if (!this.sceneBBox) return { min: -10, max: 10 };
    return { min: this.sceneBBox.min[axis], max: this.sceneBBox.max[axis] };
  }

  /**
   * Axis-aligned section cut, Tekla-style. `position` is a world coordinate
   * along `axis`; geometry on the negative side of the plane is clipped away
   * (flip=true clips the other side instead). Global — applies to every
   * material via renderer.clippingPlanes, no per-material wiring needed.
   */
  setClipPlane(axis, enabled, position, flip) {
    if (!enabled) {
      this.#clipPlaneObjs[axis] = null;
    } else {
      const normal = new THREE.Vector3(
        axis === "x" ? 1 : 0, axis === "y" ? 1 : 0, axis === "z" ? 1 : 0,
      );
      if (flip) normal.negate();
      const point = new THREE.Vector3(
        axis === "x" ? position : 0, axis === "y" ? position : 0, axis === "z" ? position : 0,
      );
      this.#clipPlaneObjs[axis] = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, point);
    }
    this.clipPlanes = Object.values(this.#clipPlaneObjs).filter(Boolean);
    this.renderer.clippingPlanes = this.clipPlanes;
    this.#needsRender = true;
  }

  // ---------- queries used by picking ----------

  /**
   * Nearest visible, non-clipped hit at client coords, or null. Shared by
   * pick() (element selection) and pickPoint() (measure tool) so both stay
   * consistent with what's actually on screen once clip planes are active —
   * three.js's Raycaster ignores renderer.clippingPlanes on its own.
   */
  #raycastVisible(clientX, clientY) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    // Raycaster does not skip invisible meshes itself, so take the nearest
    // visible hit (hits come back sorted by distance).
    const hits = this.raycaster.intersectObjects(this.modelGroup.children, false);
    for (const hit of hits) {
      if (!hit.object.visible) continue;
      if (this.clipPlanes.some((p) => p.distanceToPoint(hit.point) < 0)) continue;
      return hit;
    }
    return null;
  }

  /** Raycast at client coords; returns expressID or null. */
  pick(clientX, clientY) {
    return this.#raycastVisible(clientX, clientY)?.object.userData.expressID ?? null;
  }

  /** Raycast at client coords; returns the world-space surface point or null. */
  pickPoint(clientX, clientY) {
    return this.#raycastVisible(clientX, clientY)?.point ?? null;
  }

  /** Projects a world point to client (viewport) coordinates, for HTML overlays. */
  worldToScreen(point) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = point.clone().project(this.camera);
    return {
      x: rect.left + ((ndc.x + 1) / 2) * rect.width,
      y: rect.top + ((1 - ndc.y) / 2) * rect.height,
      behind: ndc.z > 1 || ndc.z < -1,
    };
  }

  /** Forces the next animation frame to render — for scene changes the viewer
      itself doesn't know about (e.g. tools drawing into viewer.scene directly). */
  requestRender() { this.#needsRender = true; }

  /**
   * Elements whose projected screen-space AABB intersects the marquee
   * rectangle (client coords). Hidden elements are excluded. For the
   * perspective camera, bbox corners at or behind the near plane are
   * discarded (they would project to near-infinite screen coordinates); an
   * element is skipped entirely when all its corners are behind the camera.
   * An element is also skipped if a single active clip plane puts every
   * corner on its clipped-away side (the standard box-vs-plane cull test) —
   * a conservative check, same spirit as the near-plane cull above, that
   * keeps the marquee from picking geometry that isn't actually visible.
   */
  elementsInRect(x1, y1, x2, y2) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const [minX, maxX] = x1 < x2 ? [x1, x2] : [x2, x1];
    const [minY, maxY] = y1 < y2 ? [y1, y2] : [y2, y1];

    this.camera.updateMatrixWorld();
    const viewMatrix = this.camera.matrixWorldInverse;
    const projMatrix = this.camera.projectionMatrix;
    const cullNear = !this.isOrthographic;
    const nearZ = -this.camera.near; // camera space looks down -Z
    const v = new THREE.Vector3(); // scratch, reused for every corner
    const clipFail = this.clipPlanes.map(() => true); // scratch, reset per mesh
    const result = [];

    for (const mesh of this.meshes.values()) {
      if (!mesh.visible) continue;
      const bb = mesh.geometry.boundingBox;
      if (!bb) continue;

      let sMinX = Infinity, sMaxX = -Infinity, sMinY = Infinity, sMaxY = -Infinity;
      let usable = 0;
      clipFail.fill(true);

      for (const x of [bb.min.x, bb.max.x]) {
        for (const y of [bb.min.y, bb.max.y]) {
          for (const z of [bb.min.z, bb.max.z]) {
            v.set(x, y, z); // world-space corner
            for (let i = 0; i < this.clipPlanes.length; i++) {
              if (this.clipPlanes[i].distanceToPoint(v) >= 0) clipFail[i] = false;
            }
            v.applyMatrix4(viewMatrix); // world -> camera space
            if (cullNear && v.z >= nearZ) continue;  // at/behind the near plane
            v.applyMatrix4(projMatrix);              // camera -> NDC (divides by w)
            const sx = rect.left + ((v.x + 1) / 2) * rect.width;
            const sy = rect.top + ((1 - v.y) / 2) * rect.height;
            sMinX = Math.min(sMinX, sx); sMaxX = Math.max(sMaxX, sx);
            sMinY = Math.min(sMinY, sy); sMaxY = Math.max(sMaxY, sy);
            usable++;
          }
        }
      }
      if (!usable) continue;
      if (clipFail.some(Boolean)) continue; // fully outside at least one clip plane

      const intersects = sMaxX >= minX && sMinX <= maxX && sMaxY >= minY && sMinY <= maxY;
      if (!intersects) continue;
      // The screen AABB of a world AABB is only tight when the element is
      // axis-aligned to the view (plan/elevation). In an oblique 3D view a
      // long bar projects to a slanted line whose screen AABB is a large,
      // mostly empty rectangle — so confirm against the real triangles.
      const r = { left: rect.left, top: rect.top, w: rect.width, h: rect.height };
      if (this.#meshTouchesRect(mesh, r, minX, maxX, minY, maxY, viewMatrix, projMatrix, cullNear, nearZ)) {
        result.push(mesh.userData.expressID);
      }
    }
    return result;
  }

  /**
   * Narrow phase for elementsInRect: true if any projected triangle of the
   * mesh overlaps the marquee (2D separating-axis test). Triangles with a
   * vertex at/behind the near plane are skipped, as are triangles whose
   * three vertices are all clipped away by the same clip plane.
   */
  #meshTouchesRect(mesh, r, minX, maxX, minY, maxY, viewMatrix, projMatrix, cullNear, nearZ) {
    const pos = mesh.geometry.attributes.position;
    const index = mesh.geometry.index;
    const n = pos.count;
    const sx = new Float32Array(n), sy = new Float32Array(n);
    const usable = new Uint8Array(n);
    const planes = this.clipPlanes;
    const clipMask = new Uint8Array(n); // bit i set = vertex clipped by plane i
    const v = new THREE.Vector3();

    for (let i = 0; i < n; i++) {
      v.fromBufferAttribute(pos, i); // geometry is baked in world coordinates
      for (let p = 0; p < planes.length; p++) {
        if (planes[p].distanceToPoint(v) < 0) clipMask[i] |= 1 << p;
      }
      v.applyMatrix4(viewMatrix);
      if (cullNear && v.z >= nearZ) continue;
      v.applyMatrix4(projMatrix);
      sx[i] = r.left + ((v.x + 1) / 2) * r.w;
      sy[i] = r.top + ((1 - v.y) / 2) * r.h;
      usable[i] = 1;
      if (!clipMask[i] && sx[i] >= minX && sx[i] <= maxX && sy[i] >= minY && sy[i] <= maxY) return true;
    }

    const triCount = index ? index.count / 3 : n / 3;
    for (let t = 0; t < triCount; t++) {
      const a = index ? index.getX(t * 3) : t * 3;
      const b = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const c = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      if (!usable[a] || !usable[b] || !usable[c]) continue;
      if (clipMask[a] & clipMask[b] & clipMask[c]) continue;
      if (triOverlapsRect(sx[a], sy[a], sx[b], sy[b], sx[c], sy[c], minX, maxX, minY, maxY)) return true;
    }
    return false;
  }
}

/** 2D separating-axis test: does triangle (a,b,c) overlap the axis-aligned rect? */
function triOverlapsRect(ax, ay, bx, by, cx, cy, minX, maxX, minY, maxY) {
  if (Math.max(ax, bx, cx) < minX || Math.min(ax, bx, cx) > maxX) return false;
  if (Math.max(ay, by, cy) < minY || Math.min(ay, by, cy) > maxY) return false;
  const tri = [ax, ay, bx, by, cx, cy];
  for (let e = 0; e < 3; e++) {
    const x0 = tri[e * 2], y0 = tri[e * 2 + 1];
    const x1 = tri[((e + 1) % 3) * 2], y1 = tri[((e + 1) % 3) * 2 + 1];
    const nx = y0 - y1, ny = x1 - x0; // edge normal
    let tMin = Infinity, tMax = -Infinity;
    for (let k = 0; k < 3; k++) {
      const d = tri[k * 2] * nx + tri[k * 2 + 1] * ny;
      tMin = Math.min(tMin, d); tMax = Math.max(tMax, d);
    }
    const r0 = minX * nx + minY * ny, r1 = maxX * nx + minY * ny;
    const r2 = minX * nx + maxY * ny, r3 = maxX * nx + maxY * ny;
    if (Math.max(r0, r1, r2, r3) < tMin || Math.min(r0, r1, r2, r3) > tMax) return false;
  }
  return true;
}
