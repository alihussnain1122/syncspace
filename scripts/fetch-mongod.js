// Fetches only the mongod binary that mongodb-memory-server needs, instead of
// the full MongoDB archive.
//
// On Windows the official archive is a ~925 MB zip, almost all of it debug
// symbols (.pdb). A zip has a central directory at its end, so HTTP range
// requests can read the directory and then download just the compressed
// bin/mongod.exe entry (~33 MB). The entry is verified against the CRC-32 in
// the official central directory and stored where mongodb-memory-server looks
// for it, together with the .md5 sidecar the library writes after its own
// extraction (without it the library treats the binary as corrupted).
//
// Other platforms ship .tgz archives (no random access) that are far smaller;
// there the library's normal download is used.
//
// Usage: npm run test:fetch-mongod
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import mmsConfig from 'mongodb-memory-server-core/lib/util/resolveConfig.js';

const { resolveConfig, ResolveConfigVariables, DEFAULT_VERSION } = mmsConfig;

if (process.platform !== 'win32' || process.arch !== 'x64') {
  console.log('Not Windows x64: mongodb-memory-server downloads a small .tgz itself. Nothing to do.');
  process.exit(0);
}

const version = resolveConfig(ResolveConfigVariables.VERSION) || DEFAULT_VERSION;
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const downloadDir = path.resolve(
  resolveConfig(ResolveConfigVariables.DOWNLOAD_DIR) || pkg.config?.mongodbMemoryServer?.downloadDir || 'node_modules/.cache/mongodb-memory-server',
);
const binaryName = `mongod-x64-win32-${version}.exe`;
const target = path.join(downloadDir, binaryName);
const url =
  resolveConfig(ResolveConfigVariables.DOWNLOAD_URL) || `https://fastdl.mongodb.org/windows/mongodb-windows-x86_64-${version}.zip`;

if (existsSync(target) && existsSync(`${target}.md5`)) {
  console.log(`Already present: ${target}`);
  process.exit(0);
}

const CHUNK = 2 * 1024 * 1024;

async function rangeOnce(start, end) {
  const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(300_000) });
  if (res.status !== 206) throw new Error(`Range request failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== end - start + 1) throw new Error(`Short read: ${buf.length} of ${end - start + 1} bytes`);
  return buf;
}

/** Downloads bytes [start, end] in chunks, retrying each chunk, with progress output. */
async function range(start, end, { progress = false } = {}) {
  const parts = [];
  for (let pos = start; pos <= end; pos += CHUNK) {
    const last = Math.min(end, pos + CHUNK - 1);
    for (let attempt = 1; ; attempt++) {
      try {
        parts.push(await rangeOnce(pos, last));
        break;
      } catch (err) {
        if (attempt >= 5) throw err;
        console.warn(`  retrying bytes ${pos}-${last} (${err.message})`);
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
    if (progress) process.stdout.write(`\r  ${(((last - start + 1) / (end - start + 1)) * 100).toFixed(0)}%`);
  }
  if (progress) process.stdout.write('\n');
  return Buffer.concat(parts);
}

const head = await fetch(url, { method: 'HEAD' });
if (!head.ok) throw new Error(`Archive not found: HTTP ${head.status} for ${url}`);
const size = Number(head.headers.get('content-length'));

// End of central directory (+ zip64 locator) lives in the last bytes.
const tailStart = Math.max(0, size - 65_536);
const tail = await range(tailStart, size - 1);
const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
if (eocd < 0) throw new Error('Not a zip archive');
let cdSize = tail.readUInt32LE(eocd + 12);
let cdOffset = tail.readUInt32LE(eocd + 16);
if (cdOffset === 0xffffffff || cdSize === 0xffffffff) {
  const z64 = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x06]));
  cdSize = Number(tail.readBigUInt64LE(z64 + 40));
  cdOffset = Number(tail.readBigUInt64LE(z64 + 48));
}
const cd = cdOffset >= tailStart ? tail.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize) : await range(cdOffset, cdOffset + cdSize - 1);

let entry = null;
for (let p = 0; p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50; ) {
  const nameLen = cd.readUInt16LE(p + 28);
  const extraLen = cd.readUInt16LE(p + 30);
  const commentLen = cd.readUInt16LE(p + 32);
  const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
  if (name.endsWith('/bin/mongod.exe')) {
    entry = {
      method: cd.readUInt16LE(p + 10),
      crc: cd.readUInt32LE(p + 16),
      compressed: cd.readUInt32LE(p + 20),
      uncompressed: cd.readUInt32LE(p + 24),
      offset: cd.readUInt32LE(p + 42),
    };
    break;
  }
  p += 46 + nameLen + extraLen + commentLen;
}
if (!entry || entry.method !== 8) throw new Error('bin/mongod.exe (deflate) not found in the archive');

console.log(`Downloading mongod.exe ${version}: ${(entry.compressed / 1e6).toFixed(1)} MB of a ${(size / 1e6).toFixed(0)} MB archive...`);
const local = await range(entry.offset, entry.offset + 29);
const dataStart = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
const data = inflateRawSync(await range(dataStart, dataStart + entry.compressed - 1, { progress: true }));
if (data.length !== entry.uncompressed || crc32(data) >>> 0 !== entry.crc) {
  throw new Error('Downloaded mongod.exe failed the CRC-32/size check; nothing was written');
}

mkdirSync(downloadDir, { recursive: true });
writeFileSync(target, data);
writeFileSync(`${target}.md5`, `${createHash('md5').update(data).digest('hex')} *${binaryName}\n`);
console.log(`Verified and saved ${target}`);
