// @ts-check
import bs58check from "bs58check";

export const urlPrefix = "automerge:";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_BYTES = /^(?:[0-9a-f]{2})+$/;

/** @param {Uint8Array} bytes @returns {string} */
function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** @param {string} uuid @returns {Uint8Array} */
function parseUuidBytes(uuid) {
  const hex = uuid.replaceAll("-", "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** @param {Uint8Array} bytes @returns {string} */
export function binaryToDocumentId(bytes) {
  return bs58check.encode(bytes);
}

/** @param {string} docId @returns {Uint8Array | undefined} */
export function documentIdToBinary(docId) {
  if (typeof docId !== "string" || !docId) return undefined;
  return bs58check.decodeUnsafe(docId);
}

/** @param {unknown} value @returns {value is string} */
export function isValidDocumentId(value) {
  return typeof value === "string" && documentIdToBinary(value) !== undefined;
}

/** @param {unknown} value @returns {value is string} */
export function isValidUuid(value) {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/**
 * Parse an `automerge:<documentId>` URL (optionally carrying `#<heads>`).
 * @param {string} url
 * @returns {{ documentId: string; binaryDocumentId: Uint8Array }}
 */
export function parseAutomergeUrl(url) {
  if (typeof url !== "string" || !url.startsWith(urlPrefix))
    throw new Error("Invalid document URL: " + url);
  const [baseUrl, , ...rest] = url.split("#");
  if (rest.length > 0) throw new Error("Invalid URL: contains multiple heads sections");
  const match = baseUrl.match(/^automerge:([^/]+)(?:\/(.*))?$/);
  if (!match) throw new Error("Invalid document URL: " + url);
  const documentId = match[1];
  const binaryDocumentId = documentIdToBinary(documentId);
  if (!binaryDocumentId) throw new Error("Invalid document URL: " + url);
  return { documentId, binaryDocumentId };
}

/** @param {unknown} value @returns {value is string} */
export function isValidAutomergeUrl(value) {
  if (typeof value !== "string" || !value.startsWith(urlPrefix)) return false;
  try {
    parseAutomergeUrl(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Format a DocumentId, binary ID, or `{ documentId }` as `automerge:<docId>`.
 * @param {string | Uint8Array | { documentId: string | Uint8Array }} arg
 * @returns {string}
 */
export function stringifyAutomergeUrl(arg) {
  if (arg instanceof Uint8Array) return `${urlPrefix}${binaryToDocumentId(arg)}`;
  if (typeof arg === "string") return `${urlPrefix}${arg}`;
  if (!arg || arg.documentId === undefined) throw new Error("Invalid documentId: " + arg);
  const encoded =
    arg.documentId instanceof Uint8Array ? binaryToDocumentId(arg.documentId) : arg.documentId;
  return `${urlPrefix}${encoded}`;
}

/** Generate a random UUIDv4-backed `automerge:<docId>` URL.
 * @returns {string}
 */
export function generateAutomergeUrl() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return `${urlPrefix}${binaryToDocumentId(bytes)}`;
}

/**
 * Normalize a binary ID, Automerge URL, base58check DocumentId, or UUID string
 * into a base58check DocumentId. Throws on invalid input.
 * @param {string | Uint8Array} id
 * @returns {string}
 */
export function interpretAsDocumentId(id) {
  if (id instanceof Uint8Array) return binaryToDocumentId(id);
  if (isValidAutomergeUrl(id)) return parseAutomergeUrl(id).documentId;
  if (isValidDocumentId(id)) return id;
  if (isValidUuid(id)) return binaryToDocumentId(parseUuidBytes(id));
  throw new Error(`Invalid AutomergeUrl: '${id}'`);
}

/**
 * Canonical lowercase hex tree ID for a 16- or 32-byte identifier (either raw
 * bytes or a 32/64-char hex string). Matches the host's stored sync tree key.
 * @param {string | Uint8Array} value
 * @returns {string}
 */
export function canonicalTreeId(value) {
  const hex =
    typeof value === "string"
      ? value.toLowerCase()
      : value instanceof Uint8Array
        ? bytesToHex(value)
        : "";
  if (!HEX_BYTES.test(hex) || (hex.length !== 32 && hex.length !== 64))
    throw new TypeError("A document tree ID must be 16 or 32 bytes");
  return hex;
}

/**
 * Convert any valid DocumentId, Automerge URL, UUID, or 16/32-byte Uint8Array
 * into its canonical lowercase hex tree ID.
 * @param {string | Uint8Array} id
 * @returns {string}
 */
export function treeIdForDocument(id) {
  if (id instanceof Uint8Array) return canonicalTreeId(id);
  if (
    typeof id === "string" &&
    HEX_BYTES.test(id.toLowerCase()) &&
    (id.length === 32 || id.length === 64)
  )
    return id.toLowerCase();
  const binary = documentIdToBinary(interpretAsDocumentId(id));
  if (!binary) throw new TypeError("Invalid document ID");
  return canonicalTreeId(binary);
}
