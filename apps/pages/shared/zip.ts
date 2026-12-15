/** Minimal deterministic stored-mode ZIP writer for small runtime bundles. */

export type ZipEntry = {
  path: string;
  content: string | Uint8Array;
};

const UTF8 = new TextEncoder();

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function validateEntryPath(path: string) {
  if (
    !path ||
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.includes("\\") ||
    path.includes("\0")
  ) {
    throw new Error(`Invalid zip entry path: ${JSON.stringify(path)}`);
  }
  for (const segment of path.split("/")) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error(`Invalid zip entry path: ${JSON.stringify(path)}`);
    }
  }
}

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const END_OF_CENTRAL_DIR_SIG = 0x06054b50;
const VERSION_NEEDED = 20;
const VERSION_MADE_BY_UNIX = (3 << 8) | 20;
const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const MAX_UINT32 = 0xffffffff;
// Fixed DOS timestamp (1980-01-01 00:00:00) keeps output byte-for-byte deterministic.
const DOS_TIME = 0x0000;
const DOS_DATE = 0x0021;
// Regular file, mode 0644, in the upper 16 bits of external file attributes.
const UNIX_FILE_ATTRS = 0o100644 << 16;

export function createZip(entries: readonly ZipEntry[]): Uint8Array<ArrayBuffer> {
  const seen = new Set<string>();
  const prepared = entries.map((entry) => {
    validateEntryPath(entry.path);
    if (seen.has(entry.path)) throw new Error(`Duplicate zip entry path: ${entry.path}`);
    seen.add(entry.path);
    const name = UTF8.encode(entry.path);
    const data = typeof entry.content === "string" ? UTF8.encode(entry.content) : entry.content;
    if (name.length > 0xffff) throw new Error(`Zip entry path too long: ${entry.path}`);
    if (data.length > MAX_UINT32)
      throw new Error(`Zip entry exceeds 32-bit size limit: ${entry.path}`);
    return { name, data, crc: crc32(data) };
  });

  if (prepared.length > 0xffff) throw new Error("Too many zip entries");

  let localSize = 0;
  let centralSize = 0;
  for (const entry of prepared) {
    localSize += 30 + entry.name.length + entry.data.length;
    centralSize += 46 + entry.name.length;
  }
  if (localSize > MAX_UINT32 || centralSize > MAX_UINT32) {
    throw new Error("Zip archive exceeds 32-bit size limit");
  }
  const totalSize = localSize + centralSize + 22;
  const output = new Uint8Array(totalSize);
  const view = new DataView(output.buffer);

  let offset = 0;
  const offsets: number[] = [];

  for (const entry of prepared) {
    offsets.push(offset);
    view.setUint32(offset, LOCAL_FILE_HEADER_SIG, true);
    view.setUint16(offset + 4, VERSION_NEEDED, true);
    view.setUint16(offset + 6, FLAG_UTF8, true);
    view.setUint16(offset + 8, METHOD_STORE, true);
    view.setUint16(offset + 10, DOS_TIME, true);
    view.setUint16(offset + 12, DOS_DATE, true);
    view.setUint32(offset + 14, entry.crc, true);
    view.setUint32(offset + 18, entry.data.length, true);
    view.setUint32(offset + 22, entry.data.length, true);
    view.setUint16(offset + 26, entry.name.length, true);
    view.setUint16(offset + 28, 0, true);
    offset += 30;
    output.set(entry.name, offset);
    offset += entry.name.length;
    output.set(entry.data, offset);
    offset += entry.data.length;
  }

  const centralStart = offset;
  for (let i = 0; i < prepared.length; i++) {
    const entry = prepared[i]!;
    view.setUint32(offset, CENTRAL_DIR_HEADER_SIG, true);
    view.setUint16(offset + 4, VERSION_MADE_BY_UNIX, true);
    view.setUint16(offset + 6, VERSION_NEEDED, true);
    view.setUint16(offset + 8, FLAG_UTF8, true);
    view.setUint16(offset + 10, METHOD_STORE, true);
    view.setUint16(offset + 12, DOS_TIME, true);
    view.setUint16(offset + 14, DOS_DATE, true);
    view.setUint32(offset + 16, entry.crc, true);
    view.setUint32(offset + 20, entry.data.length, true);
    view.setUint32(offset + 24, entry.data.length, true);
    view.setUint16(offset + 28, entry.name.length, true);
    view.setUint16(offset + 30, 0, true);
    view.setUint16(offset + 32, 0, true);
    view.setUint16(offset + 34, 0, true);
    view.setUint16(offset + 36, 0, true);
    view.setUint32(offset + 38, UNIX_FILE_ATTRS, true);
    view.setUint32(offset + 42, offsets[i]!, true);
    offset += 46;
    output.set(entry.name, offset);
    offset += entry.name.length;
  }

  view.setUint32(offset, END_OF_CENTRAL_DIR_SIG, true);
  view.setUint16(offset + 4, 0, true);
  view.setUint16(offset + 6, 0, true);
  view.setUint16(offset + 8, prepared.length, true);
  view.setUint16(offset + 10, prepared.length, true);
  view.setUint32(offset + 12, centralSize, true);
  view.setUint32(offset + 16, centralStart, true);
  view.setUint16(offset + 20, 0, true);

  return output;
}
