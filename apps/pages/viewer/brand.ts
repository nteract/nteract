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

const VALID_MARK_HREF = /^\/brand-mark(?:-dark)?\.svg(?:[?#]|$)/;
const brandCache = new WeakMap<Document, ViewerBrand>();

function validMarkHref(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return VALID_MARK_HREF.test(value) ? value : null;
}

/**
 * Read deployment brand overrides from `<meta name="pages-brand" content="...">`
 * injected by `worker/deployment-brand.ts`, cached per `Document` so renders do
 * not repeat DOM queries or JSON parsing.
 */
export function readDeploymentBrand(
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): ViewerBrand {
  if (!doc) return DEFAULT_BRAND;
  const cached = brandCache.get(doc);
  if (cached) return cached;
  const raw = doc.querySelector('meta[name="pages-brand"]')?.getAttribute("content");
  if (!raw) {
    brandCache.set(doc, DEFAULT_BRAND);
    return DEFAULT_BRAND;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      brandCache.set(doc, DEFAULT_BRAND);
      return DEFAULT_BRAND;
    }
    const record = parsed as Record<string, unknown>;
    const name =
      typeof record.name === "string" && record.name.trim() ? record.name.trim() : PRODUCT_NAME;
    const mark = validMarkHref(record.mark) ?? BRAND_MARK_HREF;
    const markDark =
      validMarkHref(record.markDark) ?? validMarkHref(record.mark) ?? BRAND_MARK_DARK_HREF;
    const resolved: ViewerBrand = Object.freeze({ name, mark, markDark });
    brandCache.set(doc, resolved);
    return resolved;
  } catch {
    brandCache.set(doc, DEFAULT_BRAND);
    return DEFAULT_BRAND;
  }
}

export const brandTabTitle = (
  title: string | null | undefined,
  brand: ViewerBrand = readDeploymentBrand(),
) => (title ? `${title} · ${brand.name}` : brand.name);
