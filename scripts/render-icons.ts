// Renders extension/icons/icon.svg to the PNG sizes the manifest and store need, and a 512px one
// for the README (docs/images/icon.png).
// The 128px store icon keeps the artwork at 96px with 16px transparent padding, per the store's image guidelines.
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const DIR = path.resolve(import.meta.dirname, "../extension/icons");
const svg = fs.readFileSync(path.join(DIR, "icon.svg"), "utf8");
const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
for (const [size, art] of [[16, 16], [32, 32], [48, 48], [128, 96]] as const) {
  const pad = (size - art) / 2;
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent"><div style="padding:${pad}px;width:${art}px;height:${art}px">${svg.replace("<svg ", `<svg width="${art}" height="${art}" `)}</div></body></html>`);
  await page.screenshot({ path: path.join(DIR, `icon-${size}.png`), omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
}
await page.setViewportSize({ width: 512, height: 512 });
await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace("<svg ", '<svg width="512" height="512" ')}</body></html>`);
await page.screenshot({ path: path.resolve(DIR, "../../docs/images/icon.png"), omitBackground: true, clip: { x: 0, y: 0, width: 512, height: 512 } });
await browser.close();
console.log("icons rendered");
