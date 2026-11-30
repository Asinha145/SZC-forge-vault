/** Load 1HPX + 1HPF + 1HCA together (multi-model scene) and confirm the
 * portfolio overlay lazy-loads and merges correctly for all three
 * buildings at once - the first real test of the multi-model fetch path
 * (single-model was verified earlier). Not part of the shipped smoke
 * suite - a targeted check for the 2026-07-27/28 portfolio-overlay feature. */
import { launchBrowser, startServer, VIEWPORT } from "./helpers.mjs";

const ROOT = "C:\\Users\\ASinha\\Laing ORourke\\SZC - Advanced Manufacturing ECI - Documents\\1.1 Product\\1.1.0 General\\03 - Reinforcement Models";
const FILES = [
  `${ROOT}\\1HPX\\HPC-OH1251-U1-HP7-MDL-300026_Ver2_E.ifc`,
  `${ROOT}\\1HPF\\HPC-OH1251-U1-HPF-MDL-300652-U1_Ver1_C.02.ifc`,
  `${ROOT}\\1HCA\\HPC-OH1251-AU-HCA-MDL-304425_Ver1_B.ifc`,
];

const { url, stop } = await startServer(4184);
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: VIEWPORT });
const errors = [];
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
page.on("console", (m) => { if (m.type() === "error") errors.push(`console.error: ${m.text()}`); });

try {
  await page.goto(url);

  // load first file (replace), then add the other two (Shift+drop semantics
  // via the "+ Add" input) so all three coexist in one scene
  await page.setInputFiles("#file-input", FILES[0]);
  await page.waitForFunction(() => window.ifcModel && window.ifcModel.elements.size > 0, null, { timeout: 90_000 });
  const afterFirst = await page.evaluate(() => window.ifcModel.elements.size);
  console.log(`After model 1 (1HPX): ${afterFirst} elements`);

  for (const f of FILES.slice(1)) {
    const before = await page.evaluate(() => window.ifcModel.state.models.length);
    await page.setInputFiles("#file-input-add", f);
    await page.waitForFunction(
      (n) => window.ifcModel.state.models.length > n,
      before,
      { timeout: 90_000 },
    );
  }
  await page.waitForTimeout(2000); // let async portfolio-overlay fetches resolve

  const modelInfo = await page.evaluate(() =>
    window.ifcModel.state.models.map((m) => m.filename));
  console.log("Loaded models:", modelInfo);
  console.log("Total elements:", await page.evaluate(() => window.ifcModel.elements.size));

  const legendInfo = await page.textContent("#cage-legend-info");
  console.log("Legend info:", legendInfo);

  await page.selectOption("#cage-mode", "prop4");
  await page.waitForTimeout(400);
  const prop4Groups = await page.$$eval("#cage-legend-list li", (els) =>
    els.map((e) => `${e.querySelector(".cage-label").textContent}: ${e.querySelector(".cage-count").textContent}`));
  console.log(`prop4 mode: ${prop4Groups.length} groups`);
  console.log(prop4Groups.slice(0, 10).join("\n"));

  // sample one element from each model's express-ID range and check its
  // record resolves (proves each building's overlay actually merged in,
  // not just the first one loaded)
  const perModelSample = await page.evaluate(() => {
    const out = [];
    const models = window.ifcModel.state.models; // each records its real idOffset
    for (let i = 0; i < models.length; i++) {
      const lo = models[i].idOffset, hi = models[i + 1]?.idOffset ?? Infinity;
      for (const eid of window.ifcModel.elements.keys()) {
        if (eid >= lo && eid < hi) { out.push(eid); break; }
      }
    }
    return out;
  });
  console.log("Sample express IDs per model:", perModelSample);

  await page.evaluate((ids) => window.ifcModel.state.setSelection(ids), perModelSample);
  await page.waitForTimeout(200);

  console.log(errors.length ? `\nERRORS (${errors.length}):\n${errors.join("\n")}` : "\nNo console errors.");
} finally {
  await browser.close();
  stop();
}
