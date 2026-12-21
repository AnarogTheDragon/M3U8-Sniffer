/**
 * Cross-browser release packager for M3U8 Sniffer (Chrome & Firefox).
 * Generates clean dist/M3U8-Sniffer-chrome-v<ver>.zip and
 * dist/M3U8-Sniffer-firefox-v<ver>.zip using POSIX forward-slash zip entries
 * so Firefox `about:debugging` and Chrome `Load unpacked` work across OSes.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist');

const RUNTIME_ENTRIES = [
  'background',
  'content',
  'popup',
  'icons',
  'LICENSE',
  'README.md'
];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function writeZipArchive(outPath, entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.zipPath, 'utf8');
    const rawBuf = entry.data;
    const compressedBuf = zlib.deflateRawSync(rawBuf);
    const useDeflate = compressedBuf.length < rawBuf.length;
    const payload = useDeflate ? compressedBuf : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);
    const { dosTime, dosDate } = toDosTimeDate(entry.mtime || new Date());

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(outPath, Buffer.concat([...localParts, centralBuf, eocd]));
}

function collectRuntimeFiles() {
  const files = [];

  function walk(absPath, relPosix) {
    const stat = fs.statSync(absPath);
    if (stat.isDirectory()) {
      const children = fs.readdirSync(absPath).sort();
      for (const child of children) {
        walk(path.join(absPath, child), `${relPosix}/${child}`);
      }
    } else if (stat.isFile()) {
      files.push({
        zipPath: relPosix,
        data: fs.readFileSync(absPath),
        mtime: stat.mtime
      });
    }
  }

  for (const item of RUNTIME_ENTRIES) {
    walk(path.join(ROOT, item), item);
  }
  return files;
}

function buildFirefoxManifest(chromeManifest) {
  const existingFxPath = path.join(ROOT, 'manifest.firefox.json');
  let geckoSettings = {
    gecko: {
      id: 'm3u8-sniffer@anarogthedragon.github.io',
      strict_min_version: '140.0',
      data_collection_permissions: { required: ['none'] }
    }
  };
  if (fs.existsSync(existingFxPath)) {
    const existingFx = JSON.parse(fs.readFileSync(existingFxPath, 'utf8'));
    if (existingFx.browser_specific_settings) {
      geckoSettings = existingFx.browser_specific_settings;
    }
  }

  const fx = structuredClone(chromeManifest);
  fx.background = {
    scripts: [chromeManifest.background.service_worker],
    type: chromeManifest.background.type || 'module'
  };
  fx.browser_specific_settings = geckoSettings;
  return fx;
}

function main() {
  const chromeManifestRaw = fs.readFileSync(path.join(ROOT, 'manifest.json'));
  const chromeManifest = JSON.parse(chromeManifestRaw.toString('utf8'));
  const version = chromeManifest.version;
  const fxManifest = buildFirefoxManifest(chromeManifest);
  const fxManifestFormatted = Buffer.from(`${JSON.stringify(fxManifest, null, 2)}\n`, 'utf8');

  fs.writeFileSync(path.join(ROOT, 'manifest.firefox.json'), fxManifestFormatted);
  fs.mkdirSync(DIST, { recursive: true });

  const sharedFiles = collectRuntimeFiles();
  const chromeZipPath = path.join(DIST, `M3U8-Sniffer-chrome-v${version}.zip`);
  const firefoxZipPath = path.join(DIST, `M3U8-Sniffer-firefox-v${version}.zip`);

  writeZipArchive(chromeZipPath, [
    { zipPath: 'manifest.json', data: chromeManifestRaw, mtime: new Date() },
    ...sharedFiles
  ]);

  writeZipArchive(firefoxZipPath, [
    { zipPath: 'manifest.json', data: fxManifestFormatted, mtime: new Date() },
    ...sharedFiles
  ]);

  console.log(`Built ${path.relative(ROOT, chromeZipPath)} (${sharedFiles.length + 1} files)`);
  console.log(`Built ${path.relative(ROOT, firefoxZipPath)} (${sharedFiles.length + 1} files)`);
}

main();
