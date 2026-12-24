// Fetches only the mongod binary that mongodb-memory-server needs, instead of
// the full MongoDB archive.
//
// On Windows the official archive is a ~925 MB zip, almost all of it debug
// symbols (.pdb). A zip has a central directory at its end, so HTTP range
// requests can read the directory and then download just the compressed
// bin/mongod.exe entry (~33 MB) in 2 MB range requests, each retried up to 5
// times. The inflated binary must match the size and CRC-32 recorded in the
// archive's central directory. That is an integrity check against corrupted
// or truncated transfers; authenticity rests on HTTPS to fastdl.mongodb.org,
// as with mongodb-memory-server's own download (MongoDB's published SHA-256
// covers the whole archive, so it cannot be checked for a single entry).
//
// Nothing is written unless verification passes. The binary is written to a
// temporary file and renamed into place, then the .md5 sidecar that
// mongodb-memory-server writes after its own extraction is added (without the
// sidecar the library treats the binary as corrupted and deletes it).
//
// Other platforms ship .tgz archives (no random access) that are far smaller;
// there the library's normal download is used.
//
// Usage: npm run test:fetch-mongod
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

const MAX_ATTEMPTS = 5;

async function withRetry(what, fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= MAX_ATTEMPTS) throw new Error(`${what} failed after ${MAX_ATTEMPTS} attempts: ${err.message}`);
      console.warn(`  retrying ${what} (attempt ${attempt} failed: ${err.message})`);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

async function rangeOnce(start, end) {
  const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(300_000) });
  if (res.status !== 206) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== end - start + 1) throw new Error(`short read: ${buf.length} of ${end - start + 1} bytes`);
  return buf;
}

/** Downloads bytes [start, end] in CHUNK-sized range requests, retrying each one. */
async function range(start, end, { progress = false } = {}) {
  const parts = [];
  for (let pos = start; pos <= end; pos += CHUNK) {
    const last = Math.min(end, pos + CHUNK - 1);
    parts.push(await withRetry(`bytes ${pos}-${last}`, () => rangeOnce(pos, last)));
    if (progress) process.stdout.write(`\r  ${(((last - start + 1) / (end - start + 1)) * 100).toFixed(0)}%`);
  }
  if (progress) process.stdout.write('\n');
  return Buffer.concat(parts);
}

const size = await withRetry('HEAD request', async () => {
  const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const n = Number(res.headers.get('content-length'));
  if (!Number.isSafeInteger(n) || n < 22) throw new Error('missing or invalid Content-Length');
  return n;
});

// End of central directory (+ zip64 locator) lives in the last bytes.
const tailStart = Math.max(0, size - 65_536);
const tail = await range(tailStart, size - 1);
const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
if (eocd < 0) throw new Error('Not a zip archive');
let cdSize = tail.readUInt32LE(eocd + 12);
let cdOffset = tail.readUInt32LE(eocd + 16);
if (cdOffset === 0xffffffff || cdSize === 0xffffffff) {
  const z64 = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x06]));
  if (z64 < 0) throw new Error('Zip64 end of central directory not found');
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
if ([entry.compressed, entry.uncompressed, entry.offset].includes(0xffffffff)) {
  throw new Error('bin/mongod.exe uses zip64 sizes, which this script does not support');
}

console.log(`Downloading mongod.exe ${version}: ${(entry.compressed / 1e6).toFixed(1)} MB of a ${(size / 1e6).toFixed(0)} MB archive...`);
const local = await range(entry.offset, entry.offset + 29);
if (local.readUInt32LE(0) !== 0x04034b50) throw new Error('Bad local file header for bin/mongod.exe');
const dataStart = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
const data = inflateRawSync(await range(dataStart, dataStart + entry.compressed - 1, { progress: true }));
if (data.length !== entry.uncompressed || crc32(data) >>> 0 !== entry.crc) {
  throw new Error('Downloaded mongod.exe failed the CRC-32/size check; nothing was written');
}

mkdirSync(downloadDir, { recursive: true });
const tmp = `${target}.${process.pid}.tmp`;
try {
  writeFileSync(tmp, data);
  rmSync(`${target}.md5`, { force: true });
  renameSync(tmp, target);
} finally {
  rmSync(tmp, { force: true });
}
writeFileSync(`${target}.md5`, `${createHash('md5').update(data).digest('hex')} *${binaryName}\n`);
console.log(`Verified and saved ${target}`);
