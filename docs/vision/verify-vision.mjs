/**
 * Playwright verification for docs/vision/index.html (file://).
 *   node verify-vision.mjs
 */
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdirSync } from "node:fs";

const dir = dirname(fileURLToPath(import.meta.url));
const html = join(dir, "index.html");
const url = `file://${html}`;
const out = "/opt/cursor/artifacts/vision-doc";
mkdirSync(out, { recursive: true });

const cases = [
  { name: "desktop-dark", width: 1440, height: 900, colorScheme: "dark" },
  { name: "desktop-light", width: 1440, height: 900, colorScheme: "light" },
  { name: "mobile-dark", width: 390, height: 844, colorScheme: "dark" },
  { name: "mobile-light", width: 390, height: 844, colorScheme: "light" },
];

function countVisibleDiagrams(figs) {
  return figs.filter((f) => {
    for (const el of f.querySelectorAll(".diagram-svg--dark, .diagram-svg--light")) {
      if (getComputedStyle(el).display !== "none") return true;
    }
    return false;
  }).length;
}

const browser = await chromium.launch();
let failed = false;

for (const c of cases) {
  const context = await browser.newContext({
    viewport: { width: c.width, height: c.height },
    colorScheme: c.colorScheme,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });

  await page.emulateMedia({ colorScheme: c.colorScheme });
  await page.goto(url, { waitUntil: "load" });

  const diagramCount = await page.locator("figure.diagram svg.mmd-svg").count();
  const visibleDiagrams = await page.locator("figure.diagram").evaluateAll(countVisibleDiagrams);

  if (diagramCount < 10) {
    console.error(`${c.name}: expected 10 inline SVGs (5×2), got ${diagramCount}`);
    failed = true;
  }
  if (visibleDiagrams !== 5) {
    console.error(`${c.name}: expected 5 visible diagrams, got ${visibleDiagrams}`);
    failed = true;
  }
  if (errors.length) {
    console.error(`${c.name}: console errors:`, errors);
    failed = true;
  }

  await page.screenshot({ path: join(out, `full-${c.name}.png`), fullPage: true });

  if (c.name.startsWith("desktop-")) {
    const ids = ["01-contexto", "02-familia", "03-indexacion", "04-despliegue", "05-consulta"];
    for (const id of ids) {
      const target = page.locator(`figure#fig-${id}`);
      await target.screenshot({ path: join(out, `diagram-${id}-${c.colorScheme}.png`) });
    }
  }

  console.log(`OK ${c.name}: ${visibleDiagrams} visible diagrams, ${errors.length} errors`);
  await context.close();
}

await browser.close();
if (failed) process.exit(1);
console.log("Screenshots:", out);