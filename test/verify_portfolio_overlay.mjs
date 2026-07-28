/** One-off verification: load a real 1HCA IFC, confirm the portfolio
 * overlay fetches and the new prop4/ewns4 modes populate with no console
 * errors. Not part of the shipped smoke suite - a targeted check for the
 * 2026-07-27 per-building lazy-load feature. */
import { launchBrowser, startServer, VIEWPORT } from "./helpers.mjs";

const FIXTURE = "C:\\Users\\ASinha\\Laing ORourke\\SZC - Advanced Manufacturing ECI - Documents\\1.1 Product\\1.1.0 General\\03 - Reinforcement Models\\1HCA\\HPC-OH1251-AU-HCA-MDL-304425_Ver1_B.ifc";

const { url, stop } = await startServer(4183);
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: VIEWPORT });
const errors = [];
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
page.on("console", (m) => { if (m.type() === "error") errors.push(`console.error: ${m.text()}`); });

try {
  await page.goto(url);
  await page.setInputFiles("#file-input", FIXTURE);
  await page.waitForFunction(() => window.ifcModel && window.ifcModel.elements.size > 0, null, { timeout: 90_000 });
  console.log("Model loaded:", await page.evaluate(() => window.ifcModel.elements.size), "elements");

  // give the async portfolio-overlay fetch a moment to resolve
  await page.waitForTimeout(1500);

  const legendInfo = await page.textContent("#cage-legend-info");
  console.log("Legend info:", legendInfo);

  await page.selectOption("#cage-mode", "prop4");
  await page.waitForTimeout(300);
  const prop4Legend = await page.$$eval("#cage-legend-list li .cage-label", (els) => els.map((e) => e.textContent));
  console.log(`prop4 mode: ${prop4Legend.length} distinct groups, sample:`, prop4Legend.slice(0, 5));

  await page.selectOption("#cage-mode", "ewns4");
  await page.waitForTimeout(300);
  const ewns4Legend = await page.$$eval("#cage-legend-list li", (els) =>
    els.map((e) => `${e.querySelector(".cage-label").textContent}: ${e.querySelector(".cage-count").textContent}`));
  console.log("ewns4 mode groups:", ewns4Legend);

  // click an element to check selection-info shows prop4/ewns4
  await page.evaluate(() => {
    const [eid] = window.ifcModel.elements.keys();
    window.ifcModel.state.setSelection([eid]);
  });
  await page.waitForTimeout(200);
  const selInfo = await page.textContent("#cage-selection-info");
  console.log("Selection info sample:\n", selInfo);

  console.log(errors.length ? `\nERRORS (${errors.length}):\n${errors.join("\n")}` : "\nNo console errors.");
} finally {
  await browser.close();
  stop();
}
