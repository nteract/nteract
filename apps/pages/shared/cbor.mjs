// @ts-check
import { Encoder, decode as cborXdecode } from "cbor-x";

const encoder = new Encoder({ tagUint8Array: false, useRecords: false });

/**
 * Encode a value to CBOR without Uint8Array tags or record extensions, matching
 * the Pages sync wire and storage format.
 * @param {unknown} value
 * @returns {Uint8Array}
 */
export function encode(value) {
  return encoder.encode(value);
}

/**
 * Decode a CBOR byte buffer.
 * @param {Uint8Array} buf
 * @returns {any}
 */
export function decode(buf) {
  return cborXdecode(buf);
}

export const cbor = Object.freeze({ encode, decode });
