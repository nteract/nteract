// @ts-check
// Pages reads Sift from the workspace, and git ignores Sift's compiled WASM.
// This makes sure packages/sift/public/wasm matches the Rust source before a
// build, a typecheck or the unit tests read it. xtask compares a fingerprint,
// so a current WASM costs under a second.
//
// .github/actions/sift-wasm sets PAGES_SIFT_WASM=prebuilt once it has the WASM
// in place, and those jobs then need no Rust toolchain here.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const BUILD = "cargo xtask artifacts ensure sift";

export function ensureSiftWasm() {
  if (process.env.PAGES_SIFT_WASM === "prebuilt") {
    if (existsSync(path.join(root, "packages/sift/public/wasm/sift_wasm_bg.wasm"))) return;
    throw Error(`PAGES_SIFT_WASM=prebuilt, but Sift's WASM is missing. Unset it, or run: ${BUILD}`);
  }
  const [command, ...args] = BUILD.split(" ");
  try {
    execFileSync(command, args, { cwd: root, stdio: ["ignore", 2, 2] });
  } catch (cause) {
    throw Error(
      `Pages needs Sift's WASM, and \`${BUILD}\` failed. It needs the Rust toolchain and wasm-pack (CONTRIBUTING.md).`,
      { cause },
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) ensureSiftWasm();
