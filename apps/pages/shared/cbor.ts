import { Encoder, decode as cborXdecode } from "cbor-x";

const encoder = new Encoder({ tagUint8Array: false, useRecords: false });

/**
 * Encode a value to CBOR without Uint8Array tags or record extensions, matching
 * the Pages sync wire and storage format.
 */
export function encode(value: unknown): Uint8Array {
  return encoder.encode(value);
}

/**
 * Decode a CBOR byte buffer.
 */
export function decode(buf: Uint8Array): unknown {
  return cborXdecode(buf);
}

export const cbor = Object.freeze({ encode, decode });
