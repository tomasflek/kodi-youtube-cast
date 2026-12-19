// Builds the installable Kodi add-on zip(s).
//
//   node build.mjs                 bundle only (build/service.youtube.cast)
//   node build.mjs x64 arm64       bundle + Node.js runtime + zip per architecture
//
// The receiver and its dependencies are bundled into one file with esbuild.
// The Node.js runtime is downloaded from nodejs.org (checksum verified) and put
// into the add-on, because Kodi itself only runs Python.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { build } from 'esbuild';

const ROOT = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
const ADDON_ID = 'service.youtube.cast';
const SRC_ADDON = path.join(ROOT, ADDON_ID);
const OUT = path.join(ROOT, 'build');
const OUT_ADDON = path.join(OUT, ADDON_ID);
const NODE_MAJOR = 24;
const ARCHES = { x64: 'x64', arm64: 'arm64' };

const version = fs.readFileSync(path.join(SRC_ADDON, 'addon.xml'), 'utf8').match(/<addon[^>]*\sversion="([^"]+)"/)[1];

// --- 1. Copy the add-on and bundle the receiver ------------------------------

fs.rmSync(OUT_ADDON, { recursive: true, force: true });
fs.cpSync(SRC_ADDON, OUT_ADDON, { recursive: true });

const receiverDir = path.join(OUT_ADDON, 'resources', 'receiver');

// Fixes for the cast library that are not released upstream yet.
const patches = (await import('./src/patches.mjs')).default;
const LIB_DIR = path.join(ROOT, 'node_modules', 'yt-cast-receiver');
const applied = new Map(patches.map((p) => [p, 0]));
const patchPlugin = {
  name: 'patch-yt-cast-receiver',
  setup(b) {
    b.onLoad({ filter: /yt-cast-receiver[\\/]dist[\\/].*\.js$/ }, (args) => {
      const rel = path.relative(LIB_DIR, args.path).split(path.sep).join('/');
      let code = fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n');
      for (const p of patches.filter((x) => x.file === rel)) {
        const count = code.split(p.find).length - 1;
        if (count !== 1) throw new Error(`Patch for ${rel} matched ${count}x: ${p.find.slice(0, 60)}`);
        code = code.replace(p.find, () => p.replace);
        applied.set(p, 1);
      }
      return { contents: code, loader: 'js' };
    });
  },
};

const result = await build({
  plugins: [patchPlugin],
  entryPoints: [path.join(ROOT, 'src', 'receiver.js')],
  outfile: path.join(receiverDir, 'lib', 'receiver.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: `node${NODE_MAJOR}`,
  minify: true,
  legalComments: 'none',
  metafile: true,
  // Some bundled CommonJS modules use require() and __dirname.
  banner: {
    js: [
      "import { createRequire as __cr } from 'node:module';",
      "import { fileURLToPath as __fu } from 'node:url';",
      "import { dirname as __dn } from 'node:path';",
      'const require = __cr(import.meta.url);',
      'const __filename = __fu(import.meta.url);',
      'const __dirname = __dn(__filename);',
    ].join(''),
  },
});

const missed = [...applied].filter(([, n]) => !n).map(([p]) => p.file);
if (missed.length) throw new Error(`Patches not applied: ${missed.join(', ')}`);

// peer-dial reads its XML templates from __dirname + '/../xml'.
fs.cpSync(path.join(ROOT, 'node_modules', '@patrickkfkan', 'peer-dial', 'xml'), path.join(receiverDir, 'xml'), { recursive: true });

// Licenses of everything that went into the bundle.
const packages = new Set();
for (const input of Object.keys(result.metafile.inputs)) {
  const m = input.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
  if (m) packages.add(m[1]);
}
let notices = 'Third-party software bundled in resources/receiver/lib/receiver.mjs\n';
for (const pkg of [...packages].sort()) {
  const dir = path.join(ROOT, 'node_modules', pkg);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const file = fs.readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
  notices += `\n${'='.repeat(78)}\n${pkg} ${meta.version} (${meta.license ?? 'see below'})\n${'='.repeat(78)}\n`;
  notices += file ? fs.readFileSync(path.join(dir, file), 'utf8').trim() + '\n' : `License: ${meta.license}\n`;
}
fs.writeFileSync(path.join(receiverDir, 'THIRD_PARTY_NOTICES.txt'), notices);
console.log(`Bundled receiver (${packages.size} packages), add-on ${ADDON_ID} ${version}.`);

// --- 2. Node.js runtime + zip per architecture -------------------------------

const arches = process.argv.slice(2);
for (const arch of arches) {
  if (!ARCHES[arch]) throw new Error(`Unknown architecture ${arch}; use ${Object.keys(ARCHES).join(', ')}`);
  const node = await fetchNode(arch);
  const files = collect(OUT_ADDON, ADDON_ID);
  files.push({ name: `${ADDON_ID}/resources/bin/node`, data: node.binary, mode: 0o755 });
  files.push({ name: `${ADDON_ID}/resources/bin/NODE_LICENSE.txt`, data: node.license, mode: 0o644 });
  files.push({ name: `${ADDON_ID}/resources/bin/NODE_VERSION.txt`, data: Buffer.from(`${node.version} linux-${arch}\n`), mode: 0o644 });
  const zipName = path.join(OUT, `${ADDON_ID}-${version}-linux-${arch}.zip`);
  fs.writeFileSync(zipName, makeZip(files));
  console.log(`${path.basename(zipName)}: ${(fs.statSync(zipName).size / 1e6).toFixed(1)} MB (Node.js ${node.version})`);
}

// --- helpers -----------------------------------------------------------------

async function fetchNode(arch) {
  const cacheDir = path.join(OUT, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const index = await (await fetch('https://nodejs.org/dist/index.json')).json();
  const release = index.find((r) => r.version.startsWith(`v${NODE_MAJOR}.`) && r.files.includes(`linux-${arch}`));
  const name = `node-${release.version}-linux-${arch}.tar.gz`;
  const base = `https://nodejs.org/dist/${release.version}`;
  const file = path.join(cacheDir, name);
  if (!fs.existsSync(file)) {
    console.log(`Downloading ${base}/${name}`);
    const res = await fetch(`${base}/${name}`);
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text();
  const expected = sums.split('\n').find((l) => l.endsWith(`  ${name}`))?.split(' ')[0];
  const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (!expected || expected !== actual) throw new Error(`Checksum mismatch for ${name}`);
  const entries = untar(zlib.gunzipSync(fs.readFileSync(file)));
  const prefix = `node-${release.version}-linux-${arch}/`;
  return {
    version: release.version,
    binary: entries.get(`${prefix}bin/node`),
    license: entries.get(`${prefix}LICENSE`),
  };
}

function untar(buf) {
  const out = new Map();
  let longName = null;
  for (let off = 0; off + 512 <= buf.length;) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const str = (a, b) => header.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 136).trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    let name = longName ?? ((str(345, 500) ? `${str(345, 500)}/` : '') + str(0, 100));
    longName = null;
    const data = buf.subarray(off + 512, off + 512 + size);
    if (type === 'L') longName = data.toString('utf8').replace(/\0.*$/s, '');
    else if (type === 'x') {
      const m = data.toString('utf8').match(/\d+ path=([^\n]+)\n/);
      if (m) longName = m[1];
    } else if (type === '0') out.set(name, Buffer.from(data));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

function collect(dir, prefix) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const name = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) files.push(...collect(full, name));
    else files.push({ name, data: fs.readFileSync(full), mode: 0o644 });
  }
  return files;
}

function makeZip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const dosTime = 0x6000; // 12:00
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const compressed = zlib.deflateRawSync(f.data, { level: 9 });
    const crc = zlib.crc32(f.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, compressed);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, so the mode below is honoured
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt16LE(dosTime, 12);
    cen.writeUInt16LE(dosDate, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(compressed.length, 20);
    cen.writeUInt32LE(f.data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(((0o100000 | f.mode) << 16) >>> 0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += local.length + name.length + compressed.length;
  }
  const cenBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cenBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cenBuf, end]);
}
