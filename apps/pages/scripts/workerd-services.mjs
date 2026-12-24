// @ts-check
// Adds services to an encoded workerd config (`workerd compile --config-only`).
//
// A Wrangler config can't define workerd's `internet` service, and
// `workerd serve` has no flag for it (cloudflare/workerd#9021). Appending one
// service to the encoded config keeps workerd's own translation of the
// Wrangler file: D1, R2, crons, assets and Durable Objects. When a Wrangler
// config can allow private addresses, delete this file and serve the project
// directory directly.
//
// Works on the Cap'n Proto encoding (https://capnproto.org/encoding.html). The
// one schema fact it relies on is that `services` is Config's first pointer
// field (`services @0` in workerd.capnp).

const WORD = 8;
const STRUCT = 0;
const FAR = 2;
const COMPOSITE = 7;

/** @typedef {{ segment: number, word: number, low: number, high: number }} Target */

/** The segments of a framed message.
 * @param {Buffer} message
 */
function readSegments(message) {
  const count = message.readUInt32LE(0) + 1;
  let offset = Math.ceil((4 + 4 * count) / WORD) * WORD;
  const segments = [];
  for (let i = 0; i < count; i++) {
    const length = message.readUInt32LE(4 + 4 * i) * WORD;
    // Copied, so rewriting a pointer leaves the caller's bytes alone.
    segments.push(Buffer.from(message.subarray(offset, offset + length)));
    offset += length;
  }
  if (offset !== message.length) throw new Error("Not a single encoded workerd config");
  return segments;
}

/** @param {readonly Buffer[]} segments */
function frame(segments) {
  const header = Buffer.alloc(Math.ceil((4 + 4 * segments.length) / WORD) * WORD);
  header.writeUInt32LE(segments.length - 1, 0);
  segments.forEach((segment, i) => header.writeUInt32LE(segment.length / WORD, 4 + 4 * i));
  return Buffer.concat([header, ...segments]);
}

/** @param {number} segment @param {number} word @returns {[number, number]} */
const farPointer = (segment, word) => [((word << 3) | FAR) >>> 0, segment];

/** Where the pointer at `word` leads, with the pointer that describes it.
 * @param {readonly Buffer[]} segments @param {number} segment @param {number} word
 * @returns {Target}
 */
function follow(segments, segment, word) {
  const low = segments[segment].readUInt32LE(word * WORD);
  const high = segments[segment].readUInt32LE(word * WORD + 4);
  if ((low & 3) !== FAR) return { segment, word: word + 1 + (low >> 2), low, high };
  const pad = low >>> 3;
  if (!(low & 4)) return follow(segments, high, pad);
  // A double-far pad: a far pointer to the object, then its description.
  return {
    segment: segments[high].readUInt32LE(pad * WORD + 4),
    word: segments[high].readUInt32LE(pad * WORD) >>> 3,
    low: segments[high].readUInt32LE((pad + 1) * WORD),
    high: segments[high].readUInt32LE((pad + 1) * WORD + 4),
  };
}

/** The Config's `services` list: its pointer, and its elements' place and size.
 * @param {readonly Buffer[]} segments
 */
function servicesOf(segments) {
  const config = follow(segments, 0, 0);
  if ((config.low & 3) !== STRUCT || config.high >>> 16 === 0)
    throw new Error("The encoded workerd config has no services");
  const pointer = { segment: config.segment, word: config.word + (config.high & 0xffff) };
  const list = follow(segments, pointer.segment, pointer.word);
  if ((list.low & 3) !== 1 || (list.high & 7) !== COMPOSITE)
    throw new Error("The encoded workerd config has no services");
  const at = list.word * WORD;
  return {
    pointer,
    segment: list.segment,
    first: list.word + 1,
    count: segments[list.segment].readUInt32LE(at) >>> 2,
    dataWords: segments[list.segment].readUInt16LE(at + 4),
    pointerWords: segments[list.segment].readUInt16LE(at + 6),
  };
}

/** `base` with every service of `extra` added after its own.
 * @param {Buffer} base @param {Buffer} extra
 */
export function appendServices(base, extra) {
  const segments = readSegments(base);
  const added = readSegments(extra);
  // Far pointers name segments by number, and `extra`'s numbers change here.
  if (added.length !== 1) throw new Error("The added workerd config must be a single segment");
  const into = servicesOf(segments);
  const from = servicesOf(added);
  if (into.dataWords !== from.dataWords || into.pointerWords !== from.pointerWords)
    throw new Error("Both configs must come from the same workerd");
  from.segment = segments.push(added[0]) - 1;

  // One new segment: the list pointer, the list's tag, then every service.
  const size = into.dataWords + into.pointerWords;
  const total = into.count + from.count;
  const list = Buffer.alloc((2 + total * size) * WORD);
  list.writeUInt32LE(1, 0);
  list.writeUInt32LE(((total * size) << 3) | COMPOSITE, 4);
  list.writeUInt32LE(total << 2, 8);
  list.writeUInt16LE(into.dataWords, 12);
  list.writeUInt16LE(into.pointerWords, 14);
  let out = 2;
  for (const source of [into, from]) {
    const bytes = segments[source.segment];
    for (let i = 0; i < source.count * size; i++, out++) {
      const word = source.first + i;
      let low = bytes.readUInt32LE(word * WORD);
      let high = bytes.readUInt32LE(word * WORD + 4);
      // A near pointer is relative to its own place, so point at the original
      // instead of moving it. Null and far pointers mean the same anywhere.
      if (i % size >= into.dataWords && (low || high) && (low & 3) !== FAR)
        [low, high] = farPointer(source.segment, word);
      list.writeUInt32LE(low, out * WORD);
      list.writeUInt32LE(high, out * WORD + 4);
    }
  }
  const [low, high] = farPointer(segments.push(list) - 1, 0);
  const { segment, word } = into.pointer;
  segments[segment].writeUInt32LE(low, word * WORD);
  segments[segment].writeUInt32LE(high, word * WORD + 4);
  return frame(segments);
}
