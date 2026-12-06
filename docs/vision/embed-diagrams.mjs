/**
 * Inlines pre-rendered SVGs into index.html. Run after build-diagrams.sh:
 *   node embed-diagrams.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const htmlPath = join(dir, "index.html");
let html = readFileSync(htmlPath, "utf8");

const diagrams = [
  { id: "01-contexto", title: "Diagrama: contexto del sistema" },
  { id: "02-familia", title: "Diagrama: núcleo y conectores" },
  { id: "03-indexacion", title: "Diagrama: flujo de indexación" },
  { id: "04-despliegue", title: "Diagrama: modos de despliegue" },
  { id: "05-consulta", title: "Diagrama: flujo de consulta" },
];

/** Mermaid emits duplicate ids (my-svg); prefix every id/url() for safe multi-SVG pages. */
function uniquifySvg(svg, prefix) {
  const from = "my-svg";
  const to = prefix;
  let out = svg.replaceAll(`id="${from}"`, `id="${to}"`);
  out = out.replaceAll(`#${from}`, `#${to}`);
  out = out.replaceAll(`url(#${from}`, `url(#${to}`);
  out = out.replaceAll(`id="${from}-`, `id="${to}-`);
  out = out.replaceAll(`#${from}-`, `#${to}-`);
  out = out.replaceAll(`url(#${from}-`, `url(#${to}-`);
  return out;
}

function loadSvg(name, variant) {
  const path = join(dir, "diagrams", "svg", `${name}-${variant}.svg`);
  let svg = readFileSync(path, "utf8");
  svg = svg.replace(/<\?xml[^?]*\?>\s*/i, "");
  const prefix = `${variant}-${name}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  svg = uniquifySvg(svg, prefix);
  svg = svg.replace("<svg ", '<svg class="mmd-svg" role="img" focusable="false" ');
  // Scale within container; preserve aspect via viewBox
  svg = svg.replace(/ style="max-width:[^"]*"/i, ' style="max-width:100%;height:auto;display:block"');
  if (!svg.includes('style="max-width')) {
    svg = svg.replace("<svg ", '<svg style="max-width:100%;height:auto;display:block" ');
  }
  return svg.trim();
}

function block(d) {
  const mmd = readFileSync(join(dir, "diagrams", `${d.id}.mmd`), "utf8").trim();
  const dark = loadSvg(d.id, "dark");
  const light = loadSvg(d.id, "light");
  return `      <figure class="diagram" id="fig-${d.id}" aria-label="${d.title}">
        <div class="diagram-scroll">
          <div class="diagram-svg diagram-svg--dark" aria-hidden="false">${dark}</div>
          <div class="diagram-svg diagram-svg--light" aria-hidden="true">${light}</div>
        </div>
        <details class="diagram-source">
          <summary>Ver fuente Mermaid</summary>
          <pre><code>${mmd.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</code></pre>
        </details>
      </figure>`;
}

// Remove CDN mermaid script
html = html.replace(/<script type="module">[\s\S]*?<\/script>\s*/i, "");

for (const d of diagrams) {
  const figRe = new RegExp(`<figure class="diagram" id="fig-${d.id}"[\\s\\S]*?</figure>`);
  const mmdRe = /<div class="mermaid">[\s\S]*?<\/div>/;
  if (figRe.test(html)) html = html.replace(figRe, block(d));
  else if (mmdRe.test(html)) html = html.replace(mmdRe, block(d));
  else throw new Error(`No diagram slot for ${d.id}`);
}

// Update footer note about CDN
html = html.replace(
  /Diagramas: Mermaid 11 vía jsDelivr CDN[^<]*/,
  "Diagramas: SVG pre-renderizados (ver <code>docs/vision/build-diagrams.sh</code>). Sin dependencias en tiempo de ejecución.",
);

writeFileSync(htmlPath, html);
console.log("Embedded", diagrams.length, "diagrams into index.html");