export interface OutputPreparerOptions {
  prepareContent(mime: string, json: string): { inline?: string; bytes?: number[] | Uint8Array };
  putBlob(blob: { hash: string; bytes: Uint8Array; mediaType: string }): Promise<unknown>;
}

type PreparedContent = { inline: string } | { blob: string; size: number };

/** MIME classification and base64 decoding belong to the shared Rust WASM. */
export function createOutputPreparer({
  prepareContent,
  putBlob,
}: OutputPreparerOptions): (
  outputs: Record<string, unknown>[],
) => Promise<Record<string, unknown>[]> {
  async function content(mime: string, value: unknown): Promise<PreparedContent> {
    const prepared = prepareContent(mime, JSON.stringify(value));
    if (typeof prepared.inline === "string") return { inline: prepared.inline };
    const bytes = new Uint8Array(prepared.bytes ?? []);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
    // A manifest must never become visible before its referenced bytes exist.
    await putBlob({ hash, bytes, mediaType: mime });
    return { blob: hash, size: bytes.byteLength };
  }
  return async (outputs) => {
    const combined: Record<string, unknown>[] = [];
    for (const output of outputs) {
      const previous = combined.at(-1);
      if (
        output.output_type === "stream" &&
        previous?.output_type === "stream" &&
        previous.name === output.name
      ) {
        previous.text = `${String(previous.text ?? "")}${String(output.text ?? "")}`;
      } else combined.push({ ...output });
    }
    const manifests: Record<string, unknown>[] = [];
    for (const output of combined) {
      const manifest: Record<string, unknown> = { ...output, output_id: crypto.randomUUID() };
      switch (output.output_type) {
        case "stream":
          manifest.text = await content("text/plain", output.text);
          break;
        case "error":
          manifest.traceback = await content("application/json", output.traceback);
          break;
        case "clear_output":
          break;
        case "update_display_data":
        case "display_data":
        case "execute_result": {
          const data: Record<string, PreparedContent> = {};
          const sourceData =
            output.data && typeof output.data === "object"
              ? (output.data as Record<string, unknown>)
              : {};
          for (const [mime, value] of Object.entries(sourceData)) {
            data[mime] = await content(mime, value);
          }
          manifest.data = data;
          break;
        }
        default:
          throw new Error(
            `Output operation requires runtime routing: ${String(output.output_type)}`,
          );
      }
      manifests.push(manifest);
    }
    return manifests;
  };
}
