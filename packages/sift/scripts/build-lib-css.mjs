import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compileSiftCss } from "./compile-css.mjs";

const lib = resolve(dirname(fileURLToPath(import.meta.url)), "../lib");
await mkdir(lib, { recursive: true });
await writeFile(resolve(lib, "style.css"), await compileSiftCss());
