// In-memory Page assets with source metadata and ranged reads for worker tests.
export class Bucket {
  objects = new Map();
  calls = [];
  async head(key) {
    this.calls.push(["head", key]);
    return this.objects.get(key) ?? null;
  }
  async put(key, bytes, options) {
    this.calls.push(["put", key]);
    if (this.objects.has(key)) return null;
    const object = {
      key,
      bytes: bytes.slice(),
      size: bytes.length,
      httpEtag: '"etag"',
      ...options,
    };
    this.objects.set(key, object);
    return object;
  }
  async get(key, options) {
    this.calls.push(["get", key]);
    const object = this.objects.get(key);
    if (!object) return null;
    const range = options?.range;
    const slice =
      range && typeof range.offset === "number" && typeof range.length === "number"
        ? object.bytes.slice(range.offset, range.offset + range.length)
        : object.bytes;
    return {
      ...object,
      body: new Blob([slice]).stream(),
      arrayBuffer: async () => slice.slice().buffer,
    };
  }
  async delete(keys) {
    for (const key of [keys].flat()) this.objects.delete(key);
  }
}
