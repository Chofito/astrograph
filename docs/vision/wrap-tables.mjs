import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const htmlPath = join(dirname(fileURLToPath(import.meta.url)), "index.html");
let html = readFileSync(htmlPath, "utf8");
html = html.replace(/(?<!<div class="table-wrap">\s*)<table>/g, '<div class="table-wrap"><table>');
html = html.replace(/<\/table>(?!\s*<\/div>)/g, "</table></div>");
writeFileSync(htmlPath, html);
console.log("Wrapped tables");