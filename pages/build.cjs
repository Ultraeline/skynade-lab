"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { gzipSync, gunzipSync } = require("node:zlib");

const root = path.dirname(__dirname);
const archive = path.resolve(process.argv[2] || path.join(root, "index.html.gz"));
const output = path.resolve(process.argv[3] || path.join(root, "_site"));
// Read the offline release as input. Publish the menu and lazy assets separately.
const html = gunzipSync(fs.readFileSync(archive)).toString("utf8");
const scripts = [...html.matchAll(/<script>\n([\s\S]*?)\n<\/script>/g)];
assert(scripts.length, "Expected the scripts from the standalone SkyNade bundle");

function findScript(signature) {
  const indices = scripts.flatMap(([ , source], index) => source.includes(signature) ? [index] : []);
  assert.equal(indices.length, 1, `Expected exactly one script containing ${signature}`);
  return indices[0];
}

function replaceOnce(source, search, replacement) {
  const index = source.indexOf(search);
  assert(index >= 0 && source.indexOf(search, index + search.length) < 0, `Expected one match for ${search.slice(0, 90)}`);
  return source.slice(0, index) + replacement + source.slice(index + search.length);
}

function dataBlock(source, start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert(first >= 0 && last > first, `Missing bundle data: ${start}`);
  return source.slice(first + start.length, last);
}

const modules = scripts.map(([, source]) => source.replaceAll("\r\n", "\n"));
const files = Object.create(null);
const origins = Object.create(null);
fs.mkdirSync(path.join(output, "assets"), { recursive: true });

function publish(name, bytes) {
  assert.match(name, /^[a-z][a-z0-9-]*$/);
  assert(!Object.hasOwn(files, name), `Duplicate asset ${name}`);
  const version = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const file = `assets/${name}-${version}.bin`;
  files[name] = file;
  fs.writeFileSync(path.join(output, file), bytes);
  console.log(`${file}  ${bytes.length} bytes`);
}

function pack(value) {
  return gzipSync(JSON.stringify(value), { level: 9 });
}

const regionsIndex = findScript("globalThis.SkyRegions={info,get}");
const regions = modules[regionsIndex];
const packetsSource = dataBlock(regions, "  const packets=", ";\n");
for (const [id, packet] of Object.entries(JSON.parse(packetsSource))) {
  const bytes = Buffer.from(packet, "base64");
  origins[id] = JSON.parse(gunzipSync(bytes)).world.origin;
  publish(id, bytes);
}
modules[regionsIndex] = replaceOnce(regions, `const packets=${packetsSource};`, "const packets=SkyPages.packets;");
modules[regionsIndex] = replaceOnce(modules[regionsIndex], "Uint8Array.from(atob(packets[id]),ch=>ch.charCodeAt(0))", "packets[id]");

const worldIndex = findScript("globalThis.SkyRetailWorld = regions");
const world = modules[worldIndex];
const worldsSource = dataBlock(world, "  const regions = ", ";\n");
const worlds = JSON.parse(worldsSource);
for (const [id, region] of Object.entries(worlds)) {
  origins[id] = region.origin;
  publish(id, pack(region));
}
modules[worldIndex] = replaceOnce(world, `  const regions = ${worldsSource};
  for (const region of Object.values(regions)) {
    install(region);
    if (region.collision) install(region.collision);
  }
  globalThis.SkyRetailWorld = regions;`, `  SkyPages.installWorld = region => {
    install(region);
    if (region.collision) install(region.collision);
    return region;
  };
  globalThis.SkyRetailWorld = SkyPages.worlds;`);

const propsIndex = findScript("window.SkyRetailProps={each,collision,instance,info}");
const props = modules[propsIndex];
const propsSource = dataBlock(props, "  const data = ", ";\n");
publish("props", pack(JSON.parse(propsSource)));
modules[propsIndex] = replaceOnce(props, `(() => {
  'use strict';
  const data = ${propsSource};`, `SkyPages.installProps = data => {
  'use strict';`);
modules[propsIndex] = replaceOnce(modules[propsIndex], "})();", "};");

const audioIndex = findScript("window.SkyAudio = Object.freeze");
const audio = modules[audioIndex];
const audioSource = dataBlock(audio, "  const recordings = ", "\n  };\n  const buffers") + "\n  }";
publish("audio", pack(JSON.parse(audioSource.replace(/^\s*\/\*.*?\*\/\s*$/gm, ""))));
modules[audioIndex] = replaceOnce(audio, `const recordings = ${audioSource};`, "const recordings = SkyPages.recordings;");
modules[audioIndex] = replaceOnce(modules[audioIndex], "if (!context || warmupScheduled) return;", "if (!context || warmupScheduled || !SkyPages.audioReady) return;");
modules[audioIndex] = replaceOnce(modules[audioIndex], "if (context) return true;", "if (context) { warmup(); return true; }");
modules[audioIndex] = replaceOnce(modules[audioIndex], "if (!enabled || paused || !context) return false;", "if (!enabled || paused || !context || !SkyPages.audioReady) return false;");

const coursesIndex = findScript("globalThis.SkyCourses={make,routes,regions,regionOf,poiFor");
modules[coursesIndex] = replaceOnce(modules[coursesIndex], "const {origin}=SkyTerrain.dataFor(region)", "const origin=SkyPages.origins[region]");
modules[coursesIndex] = replaceOnce(modules[coursesIndex], "available:id=>!!(routes[id]&&globalThis.SkyTerrain?.dataFor(id)&&globalThis.SkyRetailProps)", "available:id=>Object.hasOwn(routes,id)");

const appIndex = findScript('makeCards();syncSettings();syncControls();createScene(');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "skynade-pages-build-"));
const app = path.join(scratch, "app.js");
try {
  fs.writeFileSync(app, modules[appIndex]);
  const result = spawnSync("git", ["apply", "--whitespace=error", path.join(__dirname, "app.patch")], { cwd: scratch, encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr.trim());
  modules[appIndex] = fs.readFileSync(app, "utf8");
} finally {
  fs.unlinkSync(app);
  fs.rmdirSync(scratch);
}

const manifest = { files, origins, baseMaps: Object.keys(worlds) };
const loader = replaceOnce(fs.readFileSync(path.join(__dirname, "assets.js"), "utf8"), "/* bundle manifest */ null", JSON.stringify(manifest));
let menu = html.replace(/<script>\n[\s\S]*?\n<\/script>/g, "");
menu = replaceOnce(menu, '<div class="scene-overlay lobby-only">', `<img id="pages-preview" alt="" hidden>
<div class="scene-overlay lobby-only">
  <p id="pages-status" role="status" hidden></p>`);
const styles = fs.readFileSync(path.join(__dirname, "lobby.css"), "utf8");
menu = replaceOnce(menu, "</head>", `<style>\n${styles}\n</style>\n</head>`);
const code = [loader, ...modules].map(source => `<script>\n${source}\n</script>`).join("\n");
menu = replaceOnce(menu, "</body>", `${code}\n</body>`);
const compressedSize = gzipSync(menu).length;
assert(compressedSize <= 1500000, `The menu exceeds its 1.5 MB gzip budget (${compressedSize} bytes)`);
fs.writeFileSync(path.join(output, "index.html"), menu);
console.log(`index.html  ${Buffer.byteLength(menu)} bytes, ${compressedSize} bytes gzip`);
