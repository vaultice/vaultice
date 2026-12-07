// Builds public/ from site/: copies assets, stamps a cache-busting build id, picks the HD logo when present,
// and wires each photo slot (data-img-src="x.jpg") to its image only if that image exists in site/assets/img.
// The old template builder is kept as build-template.mjs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(DIR, "site"), PUB = path.join(DIR, "public");
const IMG = path.join(SRC, "assets", "img");
const BUILD = Date.now().toString(36);
const logo = fs.existsSync(path.join(IMG, "logo-hd.png")) ? "logo-hd.png" : "logo.png";
let h = fs.readFileSync(path.join(SRC, "index.html"), "utf8");
h = h.replaceAll("LOGO_FILE", logo).replaceAll("v=BUILD", "v=" + BUILD);
let wired = 0, missing = [];
h = h.replace(/data-img-src="([^"]+)"/g, (_, f) => {
  if (fs.existsSync(path.join(IMG, f))) { wired++; return `data-img style="--img:url(/assets/img/${f})"`; }
  missing.push(f); return "";
});
fs.cpSync(path.join(SRC, "assets"), path.join(PUB, "assets"), { recursive: true });
fs.writeFileSync(path.join(PUB, "index.html"), h);
console.log(`built public/index.html ${(h.length / 1024).toFixed(0)} KB · logo ${logo} · photos ${wired} wired${missing.length ? ", waiting for " + missing.join(", ") : ""}`);
