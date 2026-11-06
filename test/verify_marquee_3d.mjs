/**
 * Targeted check for the oblique-3D marquee fix (not part of the smoke suite).
 * In the iso view, for several marquee rects, compares:
 *   OLD = screen AABB of each element's world AABB intersects rect (previous logic)
 *   NEW = viewer.elementsInRect (AABB broad phase + triangle narrow phase)
 *   RAY = ids hit by a dense raycast grid inside the rect (visible surfaces)
 * Expect: NEW ⊆ OLD, RAY ⊆ NEW (no visible element inside the box is lost).
 * Usage: node test/verify_marquee_3d.mjs <fixture.ifc>
 */
import { launchBrowser, loadModel, startServer, VIEWPORT } from "./helpers.mjs";

const fixture = process.argv[2];
const server = await startServer(8179);
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: VIEWPORT });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto(server.url);
await loadModel(page, fixture);

const out = await page.evaluate(async () => {
  const v = window.ifcModel.viewer;
  const THREE = await import("three");
  const report = [];
  for (const view of ["iso", "top"]) {
    v.setStandardView(view);
    v.renderer.render(v.scene, v.camera);
    const r = v.renderer.domElement.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const rects = [[-40, -40, 40, 40], [-120, -30, 0, 60], [20, -100, 140, 0], [-200, 50, -60, 160]];
    for (const [a, b, c, d] of rects) {
      const x1 = cx + a, y1 = cy + b, x2 = cx + c, y2 = cy + d;
      // OLD logic, reproduced
      v.camera.updateMatrixWorld();
      const old = new Set();
      const p = new THREE.Vector3();
      for (const m of v.meshes.values()) {
        if (!m.visible) continue;
        const bb = m.geometry.boundingBox;
        let mnx = Infinity, mxx = -Infinity, mny = Infinity, mxy = -Infinity;
        for (const x of [bb.min.x, bb.max.x]) for (const y of [bb.min.y, bb.max.y]) for (const z of [bb.min.z, bb.max.z]) {
          p.set(x, y, z).project(v.camera);
          const sx = r.left + ((p.x + 1) / 2) * r.width, sy = r.top + ((1 - p.y) / 2) * r.height;
          mnx = Math.min(mnx, sx); mxx = Math.max(mxx, sx); mny = Math.min(mny, sy); mxy = Math.max(mxy, sy);
        }
        if (mxx >= x1 && mnx <= x2 && mxy >= y1 && mny <= y2) old.add(m.userData.expressID);
      }
      const t0 = performance.now();
      const neu = new Set(v.elementsInRect(x1, y1, x2, y2));
      const ms = performance.now() - t0;
      const ray = new Set();
      for (let x = x1; x <= x2; x += 2) for (let y = y1; y <= y2; y += 2) {
        const id = v.pick(x, y); if (id !== null) ray.add(id);
      }
      report.push({
        view, rect: [a, b, c, d], old: old.size, new: neu.size, ray: ray.size, ms: +ms.toFixed(1),
        newNotInOld: [...neu].filter((i) => !old.has(i)).length,
        rayMissedByNew: [...ray].filter((i) => !neu.has(i)).length,
      });
    }
  }
  return report;
});
console.table(out);
console.log("page errors:", errors.length ? errors : "none");
await browser.close();
server.stop();
