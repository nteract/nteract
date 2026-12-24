import { Encoder, decode as cborXdecode } from "cbor-x";

const encoder = new Encoder({ tagUint8Array: false, useRecords: false });

/**
 * Encode a value to CBOR without Uint8Array tags or record extensions, matching
 * the Pages sync wire and storage format.
 *
 * The result owns its buffer. cbor-x returns a view into a pooled buffer of
 * hundreds of kilobytes, and Durable Object storage saves the whole buffer
 * behind a view, so a pooled view must not leave this module.
 */
export function encode(value: unknown): Uint8Array<ArrayBuffer> {
  return new Uint8Array(encoder.encode(value));
}

/**
 * Decode a CBOR byte buffer.
 */
export function decode(buf: Uint8Array): unknown {
  return cborXdecode(buf);
}

export const cbor = Object.freeze({ encode, decode });
