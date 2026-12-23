// @ts-check
import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Lazy viewer stylesheets injected on demand by the chunk that imports them
 * rather than bundled into render-blocking `app.css`.
 *
 * `before` sheets insert their `<style>` ahead of the entire `app.css` bundle
 * (ahead of both `wordgard-prose.css` and `style.css`), so they should avoid
 * equal-specificity collisions with `wordgard-prose.css` and let `style.css`
 * overrides win. `after` sheets insert immediately after `app.css` (before
 * `/deployment-theme.css`) so they win over `style.css` just as before.
 */
export const LAZY_STYLES = Object.freeze({
  "comments.css": "before",
  "link-popover.css": "before",
  "page-link-card.css": "before",
  "pane-header.css": "before",
  "published-preview.css": "before",
  "save-status.css": "before",
  "sharing-panel.css": "before",
  "sources-panel.css": "before",
  "wordgard.css": "before",
  "choice-menu.css": "after",
  "formatting-toolbar.css": "after",
  "get-started.css": "after",
  "go-to.css": "after",
  "library-list.css": "after",
  "page-menu.css": "after",
  "page-outline.css": "after",
  "page-rail.css": "after",
  "phone-sheet.css": "after",
  "project-filter-bar.css": "after",
  "sub-pages.css": "after",
});

const LAZY_STYLE_FILTER = new RegExp(
  `(?:^|[/\\\\])viewer[/\\\\](${Object.keys(LAZY_STYLES)
    .map((name) => name.replace(".", "\\."))
    .join("|")})$`,
);

/** Generate the idempotent self-injecting JS module for a minified stylesheet.
 * @param {string} name
 * @param {string} css
 * @param {"before" | "after"} position
 */
export function lazyStyleModule(name, css, position) {
  return [
    `if (typeof document !== "undefined" && !document.querySelector(${JSON.stringify(`style[data-pages-style="${name}"]`)})) {`,
    `  const el = document.createElement("style");`,
    `  el.setAttribute("data-pages-style", ${JSON.stringify(name)});`,
    `  el.textContent = ${JSON.stringify(css)};`,
    `  const appLink = document.querySelector('link[rel="stylesheet"][href^="/app-"], link[rel="stylesheet"][href="/app.css"]');`,
    position === "before"
      ? `  if (appLink) appLink.before(el); else document.head.prepend(el);`
      : `  if (appLink) appLink.after(el); else document.head.append(el);`,
    `}`,
  ].join("\n");
}

/** esbuild plugin compiling lazy viewer CSS files into self-injecting JS
 * modules so `app.css` only ships styles needed for `/` and cold-open previews.
 * @param {string} app
 * @returns {import("esbuild").Plugin}
 */
export function browserLazyStylesPlugin(app) {
  const viewerRoot = path.resolve(app, "viewer") + path.sep;
  return {
    name: "pages-browser-lazy-styles",
    setup(build) {
      build.onLoad({ filter: LAZY_STYLE_FILTER }, async (args) => {
        const resolved = path.resolve(args.path);
        if (!resolved.startsWith(viewerRoot)) return undefined;
        const name = path.basename(resolved);
        const position = LAZY_STYLES[/** @type {keyof typeof LAZY_STYLES} */ (name)];
        if (!position) return undefined;
        const raw = await readFile(resolved, "utf8");
        const { code } = await build.esbuild.transform(raw, { loader: "css", minify: true });
        return {
          contents: lazyStyleModule(name, code.trim(), position),
          loader: "js",
          resolveDir: path.dirname(resolved),
        };
      });
    },
  };
}
