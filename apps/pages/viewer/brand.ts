import { BRAND_MARK_DARK_HREF, BRAND_MARK_HREF } from "../shared/brand-mark.ts";
import { PRODUCT_NAME } from "../shared/product.ts";

export type ViewerBrand = Readonly<{
  name: string;
  mark: string;
  markDark: string;
}>;

const DEFAULT_BRAND: ViewerBrand = Object.freeze({
  name: PRODUCT_NAME,
  mark: BRAND_MARK_HREF,
  markDark: BRAND_MARK_DARK_HREF,
});

function validMarkHref(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.startsWith("/brand-mark.svg") || value.startsWith("/brand-mark-dark.svg")) return value;
  return null;
}

/**
 * Read deployment brand overrides from `<meta name="pages-brand" content="...">`
 * injected by `worker/deployment-brand.ts`, falling back to built-in Pages
 * defaults when unconfigured or running without a DOM.
 */
export function readDeploymentBrand(
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): ViewerBrand {
  const raw = doc?.querySelector('meta[name="pages-brand"]')?.getAttribute("content");
  if (!raw) return DEFAULT_BRAND;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return DEFAULT_BRAND;
    const record = parsed as Record<string, unknown>;
    const name =
      typeof record.name === "string" && record.name.trim() ? record.name.trim() : PRODUCT_NAME;
    const mark = validMarkHref(record.mark) ?? BRAND_MARK_HREF;
    const markDark =
      validMarkHref(record.markDark) ?? validMarkHref(record.mark) ?? BRAND_MARK_DARK_HREF;
    return { name, mark, markDark };
  } catch {
    return DEFAULT_BRAND;
  }
}

export const brandTabTitle = (
  title: string | null | undefined,
  brand: ViewerBrand = readDeploymentBrand(),
) => (title ? `${title} · ${brand.name}` : brand.name);
