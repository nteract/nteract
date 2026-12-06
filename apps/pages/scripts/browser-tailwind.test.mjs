import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  browserTailwindPlugin,
  collectTailwindCandidates,
  collectViewerClassCandidates,
  compilePagesTailwind,
  tailwindSourceFiles,
} from "./browser-tailwind.mjs";

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(app, "../..");

test("compilePagesTailwind compiles tokens and referenced utilities without preflight or raw Tailwind at-rules", async () => {
  const css = await compilePagesTailwind(path.join(app, "viewer/tailwind.css"), app, {
    root: repoRoot,
    extraCandidates: [
      "rounded-md",
      "rounded-lg",
      "bg-primary",
      "text-primary-foreground",
      "hover:bg-primary/90",
      "bg-danger-action",
      "hover:bg-danger-action/90",
      "focus-visible:ring-1",
      "focus-visible:ring-ring",
      "dark:bg-popover",
      "[&_svg]:size-4",
    ],
  });
  assert.doesNotMatch(css, /@theme\s+inline/, "Tailwind @theme inline is compiled away");
  assert.doesNotMatch(css, /@custom-variant\b/, "Tailwind @custom-variant is compiled away");
  assert.match(css, /--radius-md:\s*calc\(var\(--radius\)\s*-\s*2px\)/);
  assert.match(css, /--shadow-popover:/);
  assert.match(css, /--sev-warn:/);
  assert.match(css, /\.rounded-md\b/);
  assert.match(css, /\.bg-primary\b/);
  assert.match(css, /\.bg-danger-action\b/);
  assert.match(
    css,
    /\.hover\\:bg-danger-action\\\/90\s*\{[\s\S]*?color-mix\(in oklab, var\(--danger-action\) 90%, transparent\)/,
    "destructive button hover opacity compiles cleanly",
  );
  assert.match(css, /\.focus-visible\\:ring-1\b/);
  assert.match(css, /\.dark\\:bg-popover\b/);
  assert.match(css, /\.\\\[\\&_svg\\\]\\:size-4\b/);
  assert.match(css, /@layer utilities\b/);
  assert.doesNotMatch(css, /\.skew-y-12\b/, "unused utilities are omitted");
  assert.doesNotMatch(
    css,
    /font-size:\s*inherit;\s*font-weight:\s*inherit;/,
    "preflight is omitted",
  );
});

test("tailwindSourceFiles follows @/components/ui/* transitively and skips tests", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pages-tailwind-scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fakeApp = path.join(root, "apps/pages");
  const write = (relative, content) => {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  write("apps/pages/viewer/Dialog.tsx", 'import { Command } from "@/components/ui/command";');
  write("apps/pages/viewer/Dialog.test.tsx", 'export const x = "skew-y-12";');
  write(
    "apps/pages/viewer/helper.ts",
    'import "@/components/ui/../../secret";\nexport const load = () => import("@/components/ui/badge");',
  );
  write("src/secret.ts", 'export const leaked = "skew-y-12";');
  write("src/components/ui/command.tsx", 'import { Dialog } from "./dialog";');
  write("src/components/ui/dialog/index.tsx", 'export const Dialog = () => "rounded-lg";');
  write("src/components/ui/badge.tsx", 'export const Badge = () => "rounded-md";');
  write("src/components/ui/unused.tsx", 'export const Unused = () => "skew-y-12";');

  const files = tailwindSourceFiles(fakeApp, root).map((f) => path.relative(root, f));
  assert.deepEqual(files, [
    "apps/pages/viewer/Dialog.tsx",
    "apps/pages/viewer/helper.ts",
    "src/components/ui/badge.tsx",
    "src/components/ui/command.tsx",
    "src/components/ui/dialog/index.tsx",
  ]);

  const candidates = new Set();
  collectTailwindCandidates(
    'const cls = `inline-flex ${on ? "bg-primary/90" : "bg-transparent"} [&_svg]:size-4 [&>svg]:size-4 w-[min(520px,calc(100vw-2rem))] max-h-[min(76dvh,660px)]`;',
    candidates,
  );
  assert.ok(candidates.has("[&>svg]:size-4"));
  assert.ok(candidates.has("inline-flex"));
  assert.ok(candidates.has("bg-primary/90"));
  assert.ok(candidates.has("bg-transparent"));
  assert.ok(candidates.has("[&_svg]:size-4"));
  assert.ok(candidates.has("w-[min(520px,calc(100vw-2rem))]"));
  assert.ok(candidates.has("max-h-[min(76dvh,660px)]"));

  const scoped = new Set();
  collectViewerClassCandidates(
    `const msg = "container table start";
     el.className = "sr-only";
     el.className = \`flex \${on ? "gap-2" : "gap-1"}\`;
     const props = { className: "px-3" };
     const el = <div className={/* } */ "my-3 rounded-md"} overlayClassName={cn("z-[200]", x && "w-[calc(100vw-2rem)]")} />;`,
    scoped,
  );
  assert.equal(scoped.has("container"), false, "prose strings are ignored");
  assert.equal(scoped.has("table"), false, "prose strings are ignored");
  assert.ok(scoped.has("sr-only"));
  assert.ok(scoped.has("flex"));
  assert.ok(scoped.has("gap-2"));
  assert.ok(scoped.has("px-3"));
  assert.ok(scoped.has("my-3"));
  assert.ok(scoped.has("rounded-md"));
  assert.ok(scoped.has("z-[200]"));
  assert.ok(scoped.has("w-[calc(100vw-2rem)]"));
});

test("tsx runtime resolves @/components/ui/button and @/lib/utils aliases", () => {
  assert.ok(Button);
  assert.equal(cn("px-2 py-1", "px-4"), "py-1 px-4");
});

test("esbuild bundles an aliased @/components/ui/button alongside viewer/tailwind.css", async (t) => {
  const scratch = mkdtempSync(path.join(tmpdir(), "pages-tailwind-esbuild-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const entry = path.join(scratch, "entry.tsx");
  writeFileSync(
    entry,
    `import "${path.join(app, "viewer/tailwind.css")}";\nexport { Button } from "@/components/ui/button";\n`,
  );
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    tsconfig: path.join(app, "tsconfig.runtime.json"),
    outdir: scratch,
    write: false,
    plugins: [browserTailwindPlugin(app)],
  });
  const cssFile = result.outputFiles.find((file) => file.path.endsWith(".css"));
  const jsFile = result.outputFiles.find((file) => file.path.endsWith(".js"));
  assert.ok(cssFile, "emits compiled CSS");
  assert.ok(jsFile, "emits bundled JS with Button");
  assert.match(jsFile.text, /inline-flex/);
  assert.match(cssFile.text, /--background:/);
  assert.doesNotMatch(cssFile.text, /@theme\s+inline/);
});
