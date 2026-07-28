/**
 * Automated smoke test (Playwright, system Edge).
 *
 * Covers, in one end-to-end flow against the fixture IFC:
 *   - file loads, element count > 0, no console errors
 *   - Pset dropdown populated; pset+property+value selection filters elements
 *   - Hide / Hide Unselected / Unhide Selected / Unhide All
 *   - measure tool: two clicks report a distance, mode-gating leaves
 *     selection untouched, Escape clears without exiting the tool
 *   - clip planes: toggling an axis clips renderer.clippingPlanes, and both
 *     raycasting (pick/pickPoint) and marquee selection respect it
 *   - click select / ctrl+click deselect on the canvas
 *   - shift+drag box select
 *   - projection toggle + standard view buttons
 *   - SZC-ARMF rows persist across a page reload (localStorage)
 *   - Export downloads valid STEP text that re-parses with web-ifc and has
 *     the SZC-ARMF pset attached to the correct GlobalId
 */
import { test, expect } from "@playwright/test";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { FIXTURE, loadModel } from "./helpers.mjs";

const require = createRequire(import.meta.url);

const BASE = "http://localhost:8177";

test.beforeAll(() => {
  if (!fs.existsSync(FIXTURE)) throw new Error(`Fixture IFC not found: ${FIXTURE}`);
});

test("end-to-end smoke", async ({ page }) => {
  const consoleErrors = [];
  page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
  page.on("pageerror", (err) => consoleErrors.push(String(err)));

  await page.goto(BASE);

  let elementCount = 0;
  await test.step("model loads with elements", async () => {
    await loadModel(page);
    elementCount = await page.evaluate(() => window.ifcModel.elements.size);
    expect(elementCount).toBeGreaterThan(0);
    await expect(page.locator("#status-elements")).toHaveText(`${elementCount} elements`);
  });

  await test.step("pset dropdown is populated", async () => {
    const options = page.locator("#pset-select option");
    expect(await options.count()).toBeGreaterThan(1);
    const names = await options.allTextContents();
    expect(names).toContain("Bylor");
  });

  let pickedGid, pickedExpressID, filterSelectedCount;
  await test.step("selecting pset + property + value filters elements", async () => {
    await page.selectOption("#pset-select", "Bylor");
    // pick the first real property of the pset
    const propValue = await page.locator("#prop-select option:nth-child(2)").getAttribute("value");
    expect(propValue).toBeTruthy();
    await page.selectOption("#prop-select", propValue);
    const firstValue = page.locator("#value-list li").first();
    await expect(firstValue).toBeVisible();
    await firstValue.click();

    filterSelectedCount = await page.evaluate(() => window.ifcModel.selection().length);
    expect(filterSelectedCount).toBeGreaterThan(0);
    await expect(page.locator("#status-selected")).toHaveText(`${filterSelectedCount} selected`);

    [pickedGid, pickedExpressID] = await page.evaluate(() => {
      const id = window.ifcModel.state.lastSelected;
      return [window.ifcModel.elements.get(id).globalId, id];
    });
    expect(pickedGid).toBeTruthy();
  });

  await test.step("value list multi-select: ctrl toggles, shift picks a range", async () => {
    const items = page.locator("#value-list li");
    const total = await items.count();
    expect(total).toBeGreaterThanOrEqual(3);
    // values partition elements for a (pset, property), so unions = sum of counts
    const counts = [];
    for (let i = 0; i < 3; i++) {
      counts.push(Number(await items.nth(i).locator(".count").textContent()));
    }
    const selCount = () => page.evaluate(() => window.ifcModel.selection().length);

    // value 0 is already picked from the previous step; ctrl+click adds value 1
    await items.nth(1).click({ modifiers: ["Control"] });
    expect(await selCount()).toBe(counts[0] + counts[1]);
    expect(await items.nth(0).getAttribute("class")).toContain("active");
    expect(await items.nth(1).getAttribute("class")).toContain("active");

    // ctrl+click value 1 again removes it
    await items.nth(1).click({ modifiers: ["Control"] });
    expect(await selCount()).toBe(counts[0]);

    // shift+click value 2 picks the range from the anchor (last ctrl+click
    // moved it to value 1), replacing the picked set with values 1..2
    await items.nth(2).click({ modifiers: ["Shift"] });
    expect(await selCount()).toBe(counts[1] + counts[2]);
    await expect(page.locator("#filter-status")).toContainText("2 values");

    // plain click restores a single-value pick for the following steps
    await items.nth(0).click();
    expect(await selCount()).toBe(filterSelectedCount);
  });

  await test.step("value list is keyboard accessible", async () => {
    const items = page.locator("#value-list li");
    const count1 = Number(await items.nth(1).locator(".count").textContent());
    await items.nth(1).focus();
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => window.ifcModel.selection().length)).toBe(count1);
    expect(await items.nth(1).getAttribute("aria-selected")).toBe("true");
    await items.nth(0).click(); // restore the single-value pick for later steps
    expect(await page.evaluate(() => window.ifcModel.selection().length)).toBe(filterSelectedCount);
  });

  await test.step("visibility toolbar", async () => {
    await page.click("#btn-hide");
    expect(await page.evaluate(() => window.ifcModel.hidden().length)).toBe(filterSelectedCount);

    await page.click("#btn-unhide-selected");
    expect(await page.evaluate(() => window.ifcModel.hidden().length)).toBe(0);

    await page.click("#btn-hide-unselected");
    expect(await page.evaluate(() => window.ifcModel.hidden().length)).toBe(elementCount - filterSelectedCount);
    // hidden meshes are actually invisible in the scene
    expect(await page.evaluate(() =>
      [...window.ifcModel.viewer.meshes.values()].filter((m) => !m.visible).length,
    )).toBe(elementCount - filterSelectedCount);

    await page.click("#btn-unhide-all");
    expect(await page.evaluate(() => window.ifcModel.hidden().length)).toBe(0);
  });

  await test.step("measure tool: two clicks report a distance, selection untouched", async () => {
    const selBefore = await page.evaluate(() => window.ifcModel.selection().length);
    const canvasRect = await page.evaluate(() => {
      const r = document.querySelector("#viewport canvas").getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    });
    const findPixel = (fxRange, fyRange) => page.evaluate(({ rect, fxRange, fyRange }) => {
      for (let fx = fxRange[0]; fx <= fxRange[1]; fx += 0.05) {
        for (let fy = fyRange[0]; fy <= fyRange[1]; fy += 0.05) {
          const x = rect.left + rect.width * fx, y = rect.top + rect.height * fy;
          if (window.ifcModel.viewer.pickPoint(x, y)) return { x, y };
        }
      }
      return null;
    }, { rect: canvasRect, fxRange, fyRange });

    const p1 = await findPixel([0.3, 0.5], [0.3, 0.5]);
    const p2 = await findPixel([0.5, 0.7], [0.5, 0.7]);
    expect(p1).not.toBeNull();
    expect(p2).not.toBeNull();

    await page.click("#btn-measure");
    await expect(page.locator("#btn-measure")).toHaveClass(/active/);
    expect(await page.evaluate(() => window.ifcModel.state.mode)).toBe("measure");

    await page.mouse.click(p1.x, p1.y);
    await expect(page.locator("#measure-label")).toBeHidden(); // one point isn't a measurement yet
    await page.mouse.click(p2.x, p2.y);
    await expect(page.locator("#measure-label")).toBeVisible();
    await expect(page.locator("#measure-label")).toContainText(/\d+\.\d{3} m/);

    // clicking to measure must not have changed the element selection
    expect(await page.evaluate(() => window.ifcModel.selection().length)).toBe(selBefore);

    // Escape clears the measurement but stays in measure mode
    await page.keyboard.press("Escape");
    await expect(page.locator("#measure-label")).toBeHidden();
    expect(await page.evaluate(() => window.ifcModel.state.mode)).toBe("measure");

    // toggling the button off returns to normal click-to-select mode
    await page.click("#btn-measure");
    await expect(page.locator("#btn-measure")).not.toHaveClass(/active/);
    expect(await page.evaluate(() => window.ifcModel.state.mode)).toBe("select");
  });

  await test.step("clip planes: cull renderer, raycasting and marquee together", async () => {
    const mid = await page.evaluate(() => {
      const { min, max } = window.ifcModel.viewer.getClipRange("x");
      return (min + max) / 2;
    });

    await page.click("#btn-clip-x");
    await expect(page.locator("#btn-clip-x")).toHaveClass(/active/);
    await expect(page.locator("#clip-slider-x")).toBeVisible();
    expect(await page.evaluate(() => window.ifcModel.viewer.renderer.clippingPlanes.length)).toBe(1);

    // range inputs reject Playwright's fill() unless the value lands exactly
    // on a step boundary; set value + dispatch "input" directly instead
    await page.locator("#clip-slider-x").evaluate((el, v) => {
      el.value = String(v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }, mid);

    // every pickable point on screen must sit on the kept (>= mid) side
    const raycastCheck = await page.evaluate((mid) => {
      const v = window.ifcModel.viewer;
      const rect = document.querySelector("#viewport canvas").getBoundingClientRect();
      let checked = 0, violations = 0;
      for (let fx = 0.1; fx <= 0.9; fx += 0.05) {
        for (let fy = 0.1; fy <= 0.9; fy += 0.05) {
          const p = v.pickPoint(rect.left + rect.width * fx, rect.top + rect.height * fy);
          if (!p) continue;
          checked++;
          if (p.x < mid - 1e-6) violations++;
        }
      }
      return { checked, violations };
    }, mid);
    expect(raycastCheck.checked).toBeGreaterThan(0);
    expect(raycastCheck.violations).toBe(0);

    // marquee-selecting the whole viewport must not pick elements that are
    // fully on the clipped-away side (bbox entirely below mid)
    const box = await page.locator("#viewport canvas").boundingBox();
    await page.keyboard.down("Shift");
    await page.mouse.move(box.x + 5, box.y + 5);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 5, box.y + box.height - 5, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.up("Shift");
    const marqueeCheck = await page.evaluate((mid) => {
      const v = window.ifcModel.viewer;
      for (const id of window.ifcModel.selection()) {
        if (v.meshes.get(id).geometry.boundingBox.max.x < mid) return false;
      }
      return true;
    }, mid);
    expect(marqueeCheck).toBe(true);
    await page.evaluate(() => window.ifcModel.state.clearSelection());

    // flip clips the other side instead
    await page.click("#btn-clip-x-flip");
    await expect(page.locator("#btn-clip-x-flip")).toHaveClass(/active/);
    const flippedCheck = await page.evaluate((mid) => {
      const v = window.ifcModel.viewer;
      const rect = document.querySelector("#viewport canvas").getBoundingClientRect();
      let checked = 0, violations = 0;
      for (let fx = 0.1; fx <= 0.9; fx += 0.05) {
        for (let fy = 0.1; fy <= 0.9; fy += 0.05) {
          const p = v.pickPoint(rect.left + rect.width * fx, rect.top + rect.height * fy);
          if (!p) continue;
          checked++;
          if (p.x > mid + 1e-6) violations++;
        }
      }
      return { checked, violations };
    }, mid);
    expect(flippedCheck.checked).toBeGreaterThan(0);
    expect(flippedCheck.violations).toBe(0);

    // turning the axis off removes it from the renderer and unblocks raycasting
    await page.click("#btn-clip-x");
    await expect(page.locator("#btn-clip-x")).not.toHaveClass(/active/);
    await expect(page.locator("#clip-slider-x")).toBeHidden();
    expect(await page.evaluate(() => window.ifcModel.viewer.renderer.clippingPlanes.length)).toBe(0);
  });

  await test.step("click select and ctrl+click deselect", async () => {
    // find a canvas pixel that actually hits an element (raycast in-page)
    const pixel = await page.evaluate(() => {
      const el = document.querySelector("#viewport canvas").getBoundingClientRect();
      for (let fx = 0.3; fx <= 0.7; fx += 0.05) {
        for (let fy = 0.3; fy <= 0.7; fy += 0.05) {
          const x = el.left + el.width * fx, y = el.top + el.height * fy;
          if (window.ifcModel.viewer.pick(x, y) !== null) return { x, y };
        }
      }
      return null;
    });
    expect(pixel).not.toBeNull();

    await page.mouse.click(pixel.x, pixel.y);
    expect(await page.evaluate(() => window.ifcModel.selection().length)).toBe(1);

    await page.keyboard.down("Control");
    await page.mouse.click(pixel.x, pixel.y);
    await page.keyboard.up("Control");
    expect(await page.evaluate(() => window.ifcModel.selection().length)).toBe(0);
  });

  await test.step("shift+drag box select", async () => {
    const box = await page.locator("#viewport canvas").boundingBox();
    const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
    await page.keyboard.down("Shift");
    await page.mouse.move(cx - 150, cy - 150);
    await page.mouse.down();
    await page.mouse.move(cx + 150, cy + 150, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.up("Shift");
    expect(await page.evaluate(() => window.ifcModel.selection().length)).toBeGreaterThan(0);
  });

  await test.step("selection made on the canvas clears picked tree values", async () => {
    // the click/box-select steps above changed the selection outside the
    // panel — stale picks must not survive, or the next ctrl+click would
    // silently re-impose them over the canvas selection
    expect(await page.locator("#value-list li.active").count()).toBe(0);
    const items = page.locator("#value-list li");
    const count1 = Number(await items.nth(1).locator(".count").textContent());
    await items.nth(1).click({ modifiers: ["Control"] });
    expect(await page.evaluate(() => window.ifcModel.selection().length)).toBe(count1);
    await page.click("#btn-clear-filter");
  });

  await test.step("orbit, pan and zoom change the camera without selecting", async () => {
    const camPos = () => page.evaluate(() => window.ifcModel.viewer.camera.position.toArray());
    const selCount = () => page.evaluate(() => window.ifcModel.selection().length);
    const box = await page.locator("#viewport canvas").boundingBox();
    const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
    const selBefore = await selCount();

    const beforeOrbit = await camPos();
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 120, cy + 60, { steps: 6 });
    await page.mouse.up();
    expect(await camPos()).not.toEqual(beforeOrbit);

    const beforePan = await camPos();
    await page.mouse.move(cx, cy);
    await page.mouse.down({ button: "right" });
    await page.mouse.move(cx + 80, cy + 40, { steps: 6 });
    await page.mouse.up({ button: "right" });
    expect(await camPos()).not.toEqual(beforePan);

    const distBefore = await page.evaluate(() =>
      window.ifcModel.viewer.camera.position.distanceTo(window.ifcModel.viewer.controls.target));
    await page.mouse.move(cx, cy);
    await page.mouse.wheel(0, -240);
    await page.waitForTimeout(100);
    const distAfter = await page.evaluate(() =>
      window.ifcModel.viewer.camera.position.distanceTo(window.ifcModel.viewer.controls.target));
    expect(distAfter).toBeLessThan(distBefore);

    expect(await selCount()).toBe(selBefore); // camera moves never select
  });

  await test.step("projection toggle and standard views", async () => {
    await expect(page.locator("#btn-projection")).toHaveText("Perspective");
    await page.click("#btn-projection");
    await expect(page.locator("#btn-projection")).toHaveText("Orthographic");
    expect(await page.evaluate(() => window.ifcModel.viewer.isOrthographic)).toBe(true);

    // orthographic zoom must survive the toggle back as camera distance
    const box = await page.locator("#viewport canvas").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const distBefore = await page.evaluate(() =>
      window.ifcModel.viewer.camera.position.distanceTo(window.ifcModel.viewer.controls.target));
    await page.mouse.wheel(0, -240);
    await page.mouse.wheel(0, -240);
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => window.ifcModel.viewer.orthoCamera.zoom)).toBeGreaterThan(1);
    await page.click("#btn-projection");
    await expect(page.locator("#btn-projection")).toHaveText("Perspective");
    const distAfter = await page.evaluate(() =>
      window.ifcModel.viewer.camera.position.distanceTo(window.ifcModel.viewer.controls.target));
    expect(distAfter).toBeLessThan(distBefore * 0.99);

    for (const view of ["top", "bottom", "left", "right", "front", "back", "iso"]) {
      await page.click(`#btn-view-${view}`);
    }
    // camera ends up along the iso diagonal relative to the model centre
    const dir = await page.evaluate(() => {
      const v = window.ifcModel.viewer;
      return v.camera.position.clone().sub(v.modelCenter).normalize().toArray();
    });
    expect(dir[0]).toBeGreaterThan(0.5);
    expect(dir[1]).toBeLessThan(-0.5);
    expect(dir[2]).toBeGreaterThan(0.5);
  });

  await test.step("SZC-ARMF rows autosave and survive a reload", async () => {
    await page.evaluate((id) => window.ifcModel.state.setSelection([id]), pickedExpressID);
    await page.click('#tabs .tab[data-tab="SZC-ARMF"]');
    await expect(page.locator("#armf-table")).toBeVisible();
    await expect(page.locator("#armf-table td.fixed-module")).toHaveText("Part Type 2");

    await page.fill("#armf-table tbody tr:nth-child(1) .armf-value-input", "F1F2");
    await page.click("#armf-add-row");
    await page.fill("#armf-table tbody tr:nth-child(2) .armf-module-input", "Checked By");
    await page.fill("#armf-table tbody tr:nth-child(2) .armf-value-input", "AS");

    await page.reload();
    await loadModel(page);
    await page.evaluate((id) => window.ifcModel.state.setSelection([id]), pickedExpressID);
    await page.click('#tabs .tab[data-tab="SZC-ARMF"]');
    await expect(page.locator("#armf-table tbody tr:nth-child(1) .armf-value-input")).toHaveValue("F1F2");
    await expect(page.locator("#armf-table tbody tr:nth-child(2) .armf-module-input")).toHaveValue("Checked By");
    await expect(page.locator("#armf-table tbody tr:nth-child(2) .armf-value-input")).toHaveValue("AS");
  });

  let exportedPath;
  await test.step("export downloads <name>-SZC.ifc with valid STEP text", async () => {
    const downloadPromise = page.waitForEvent("download");
    await page.click("#btn-export");
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe("2HWX0208AC1-SZC.ifc");
    exportedPath = path.join(os.tmpdir(), `szc-export-${Date.now()}.ifc`);
    await download.saveAs(exportedPath);

    const text = fs.readFileSync(exportedPath, "utf-8");
    expect(text.startsWith("ISO-10303-21")).toBe(true);
    expect(text).toContain("SZC-ARMF");
    expect(text.trimEnd().endsWith("END-ISO-10303-21;")).toBe(true);
  });

  await test.step("exported file re-parses; SZC-ARMF pset attached to correct GlobalId", async () => {
    const WebIFC = require("web-ifc");
    const api = new WebIFC.IfcAPI();
    await api.Init();
    const modelID = api.OpenModel(new Uint8Array(fs.readFileSync(exportedPath)));

    // collect SZC-ARMF psets and the GlobalIds they are related to
    const armfByGid = new Map();
    const rels = api.GetLineIDsWithType(modelID, WebIFC.IFCRELDEFINESBYPROPERTIES);
    for (let i = 0; i < rels.size(); i++) {
      const rel = api.GetLine(modelID, rels.get(i));
      const pdefID = rel.RelatingPropertyDefinition?.value;
      if (!pdefID || api.GetLineType(modelID, pdefID) !== WebIFC.IFCPROPERTYSET) continue;
      const pset = api.GetLine(modelID, pdefID);
      if (pset.Name?.value !== "SZC-ARMF") continue;
      const props = {};
      for (const h of pset.HasProperties) {
        const p = api.GetLine(modelID, h.value);
        props[p.Name.value] = p.NominalValue?.value;
      }
      for (const ref of rel.RelatedObjects) {
        const gid = api.GetLine(modelID, ref.value).GlobalId?.value;
        armfByGid.set(gid, props);
      }
    }

    expect(armfByGid.size).toBe(1);
    expect(armfByGid.has(pickedGid)).toBe(true);
    expect(armfByGid.get(pickedGid)).toEqual({ "Part Type 2": "F1F2", "Checked By": "AS" });

    // original content is untouched: same element count, original psets intact
    const beams = api.GetLineIDsWithType(modelID, WebIFC.IFCBEAM).size();
    const bars = api.GetLineIDsWithType(modelID, WebIFC.IFCREINFORCINGBAR).size();
    expect(beams + bars).toBe(elementCount);
    api.CloseModel(modelID);
  });

  await test.step("SZC-ARMF '−' removes an added row and persists", async () => {
    // the SZC-ARMF tab is still open on the picked element from the earlier step
    const rows = page.locator("#armf-table tbody tr");
    expect(await rows.count()).toBe(2);
    await expect(rows.nth(0).locator(".armf-remove-row")).toHaveCount(0); // row 1 not removable

    await page.click("#armf-add-row");
    await page.fill("#armf-table tbody tr:nth-child(3) .armf-module-input", "Temp");
    await page.fill("#armf-table tbody tr:nth-child(3) .armf-value-input", "X");
    expect(await rows.count()).toBe(3);

    await rows.nth(2).locator(".armf-remove-row").click();
    expect(await rows.count()).toBe(2);

    const saved = await page.evaluate(
      ([file, gid]) => JSON.parse(localStorage.getItem(`SZC-ARMF::${file}`))[gid],
      [path.basename(FIXTURE), pickedGid],
    );
    expect(saved).toHaveLength(2);
    expect(saved.some((r) => r.module === "Temp")).toBe(false);
  });

  await test.step("re-importing the exported file round-trips SZC-ARMF", async () => {
    await page.setInputFiles("#file-input", exportedPath);
    const exportedName = path.basename(exportedPath);
    await page.waitForFunction(
      (name) => window.ifcModel.filename === name && window.ifcModel.elements.size > 0,
      exportedName,
      { timeout: 90_000 },
    );
    const expr = await page.evaluate((gid) => window.ifcModel.globalIdToExpress.get(gid), pickedGid);
    await page.evaluate((id) => window.ifcModel.state.setSelection([id]), expr);
    // exactly one SZC-ARMF tab even though the source file now contains the pset
    await expect(page.locator('#tabs .tab[data-tab="SZC-ARMF"]')).toHaveCount(1);
    await page.click('#tabs .tab[data-tab="SZC-ARMF"]');
    // editable table is seeded from the source pset (fresh filename, no localStorage)
    await expect(page.locator("#armf-table tbody tr:nth-child(1) .armf-value-input")).toHaveValue("F1F2");
    await expect(page.locator("#armf-table tbody tr:nth-child(2) .armf-module-input")).toHaveValue("Checked By");
    await expect(page.locator("#armf-table tbody tr:nth-child(2) .armf-value-input")).toHaveValue("AS");
  });

  await test.step("no console errors", async () => {
    expect(consoleErrors).toEqual([]);
  });
});
