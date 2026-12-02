// @ts-check
// The Pages mark, inlined so no HTML page needs a route or a request for it.
// Every page links it as the tab icon and shows it in the header brand.
//
// BRAND_MARK_SVG and BRAND_MARK_DARK_SVG are copies of brand/pages-logo.svg and
// brand/pages-logo-dark.svg. Pages CI checks out only the Pages tree and the
// Worker has no file system, so the module carries the text itself.
// scripts/build.test.mjs checks that each copy matches its file: edit the file,
// then paste it here.
export const BRAND_MARK_SVG = `<svg width="512" height="512" viewBox="0 0 512 512" fill="none" xmlns="http://www.w3.org/2000/svg">
<title>nteract Pages</title>
<!-- The nteract notebook's back panel, cover and spine, with a sparkle on the
     cover's top-left corner. The cover outline stops short of the sparkle. -->
<defs>
  <clipPath id="back-panel">
    <rect x="37" y="28" width="454" height="437" rx="80"/>
  </clipPath>
</defs>
<g clip-path="url(#back-panel)">
  <rect x="37" y="28" width="219" height="218" fill="#009966" fill-opacity="0.67"/>
  <rect x="256" y="28" width="235" height="218" fill="#0084D1" fill-opacity="0.67"/>
  <rect x="37" y="246" width="219" height="219" fill="#6E0099" fill-opacity="0.67"/>
  <rect x="256" y="246" width="235" height="219" fill="#D1CE00" fill-opacity="0.67"/>
</g>
<path d="M122.5 40A28 28 0 0 1 146.5 26.5H424.5A50 50 0 0 1 474.5 76.5V383.5A50 50 0 0 1 424.5 433.5H146.5A28 28 0 0 1 118.5 405.5V122" stroke="black" stroke-width="32" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M220 26.5V483" stroke="black" stroke-width="32" stroke-linecap="round"/>
<path d="M70 22Q74 76 127 80Q74 84 70 138Q66 84 13 80Q66 76 70 22Z" fill="#54BA98" stroke="black" stroke-width="18" stroke-linejoin="round"/>
</svg>
`;

export const BRAND_MARK_DARK_SVG = `<svg width="512" height="512" viewBox="0 0 512 512" fill="none" xmlns="http://www.w3.org/2000/svg">
<title>nteract Pages — dark mode</title>
<!-- pages-logo.svg for dark surfaces: the same shapes, off-white strokes, and
     deeper opaque fields so the panel doesn't glare beside dark UI. -->
<defs>
  <clipPath id="back-panel-dark">
    <rect x="37" y="28" width="454" height="437" rx="80"/>
  </clipPath>
</defs>
<g clip-path="url(#back-panel-dark)">
  <rect x="37" y="28" width="219" height="218" fill="#0A7468"/>
  <rect x="256" y="28" width="235" height="218" fill="#095B8D"/>
  <rect x="37" y="246" width="219" height="219" fill="#5E1F70"/>
  <rect x="256" y="246" width="235" height="219" fill="#B5AA03"/>
</g>
<path d="M122.5 40A28 28 0 0 1 146.5 26.5H424.5A50 50 0 0 1 474.5 76.5V383.5A50 50 0 0 1 424.5 433.5H146.5A28 28 0 0 1 118.5 405.5V122" stroke="#E8EEE9" stroke-width="32" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M220 26.5V483" stroke="#E8EEE9" stroke-width="32" stroke-linecap="round"/>
<path d="M70 22Q74 76 127 80Q74 84 70 138Q66 84 13 80Q66 76 70 22Z" fill="#0A7468" stroke="#E8EEE9" stroke-width="18" stroke-linejoin="round"/>
</svg>
`;

const svgDataUrl = (svg) => `data:image/svg+xml,${encodeURIComponent(svg)}`;

export const BRAND_MARK_HREF = svgDataUrl(BRAND_MARK_SVG);
export const BRAND_MARK_DARK_HREF = svgDataUrl(BRAND_MARK_DARK_SVG);

/** An SVG's children, without its root element or title. */
const svgBody = (svg) =>
  svg.slice(svg.indexOf(">") + 1, svg.lastIndexOf("</svg>")).replace(/<title>[^<]*<\/title>/, "");

// The tab icon follows the browser's color scheme, not the page's theme toggle:
// it sits in the browser's tab strip. The two marks use distinct clip-path ids,
// so their bodies can share one document.
const TAB_ICON_SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">` +
  `<style>.dark{display:none}@media (prefers-color-scheme:dark){.light{display:none}.dark{display:inline}}</style>` +
  `<g class="light" fill="none">${svgBody(BRAND_MARK_SVG)}</g>` +
  `<g class="dark" fill="none">${svgBody(BRAND_MARK_DARK_SVG)}</g></svg>`;

export const TAB_ICON_HREF = svgDataUrl(TAB_ICON_SVG);

// The light mark at 32x32, for browsers that take only raster tab icons.
// Regenerate it from apps/pages with
// `rsvg-convert -w 32 -h 32 brand/pages-logo.svg | base64 | tr -d '\n'`.
// scripts/build.test.mjs checks that it decodes to a complete 32x32 PNG.
export const FAVICON_HREF =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABmJLR0QA/wD/AP+gvaeTAAADYUlEQVRYhe2XXWhTZxjHf+85JydJ07SnMbVra+ZHprXUWTa22W0thcHsKgjqGBvodiMIK8MJCruYg8EuvBheebG5wUTRi33AQIUVN2Su0nWwUkWqzk2brXZxpilJY0xOcz52sSRLqsWjxG4X/cMD5zzn/57nd573fTnnCO5UIxDNHwugDWid5WkDrgPJu4yfSwYwCvwK2HOZ1iFEClB4/7Vl+Dzf5s2VjAFgRaGgMgugG9uupq/nc8ZuLCad7cSrZgkFJ4uOtO5mIl6PV9UJBWPkmp09v2UI/rqqkZ3uBE4CTwJZUWJplTzqcF045ElMJxNm34tn+eFSiKfCUZoD6aJreKyeT7/rZsmiGHu3nCH2ljMAgExS4eC2buJ/1AHbgc8kZHmrq8ozICny+ZZX1ru79u0UwcZHaqQPvu6VI5MNJG+rzivcQ95ag7W9YwB4/N0AEgACG0kI27QEdn6FCAAx52J5cIiaHAC+wGMACqZ5LJc2j9H30r4rh0/vjp27rCRuTSetPRuHuHqjllVNiYpDAKheLxQ6AND+6JTVsfJy/OI1YW5+eoT+c2GODjzP96OhhwIghCgHAGhtjqEqBi1NCfScC4DMzOydUlGVA6wJTfHey/1IUuXn3hEAQH1Ndr6K3x1gnrUA8J8DFLfYho/DKWXGniicD/1+puUmEB6qTrRFwsX8eCIpRoDqmKS/cCA80bP/zfsq2P/bhO8E0Oi+bkRLAcIjmh/s4qttlCrfTSAQ92tL41oxn6M2CODR3e6lo1pz5+LB+wKIBAmcADRPSonyP5iCBYAFgAWAUgB9Pgr+GaUKwO9nqgzAxoyUGhVUAyDLLXelig/+SN3x46wEWL6cs5D/9ATYwcFaN9YBEF6AX/ip4RSHugTCVlBz/4JakkFOEUiWgstQvM4aZ9uIbBYXwONrGP/yK9pWryYlFwzDnNSfYeO4gHWAHGRJWidjTjK+yGDGZWHK/4SV75otLEzZMHAcmkamZz1X3t3Lto4OrpV1oKBdfLTMRLxqY68VCNXCEhlSrsL1CBeCpzn6XICmyU28Pbj11DuOOiDL6AGNn80ZvnjiWSKF/B0ApdrDhz5oKMt9wq6uaaa+EcgDuznU+/r5NxwBtLeTvrfLmVYBOeBIpW74IGoAKvLL9jdPjTVQV7jhbAAAAABJRU5ErkJggg==";

/** The tab icon links for a page's head: the PNG, then the SVG that browsers
 * with SVG tab icons prefer. */
export const FAVICON_LINK =
  `<link rel="icon" type="image/png" sizes="32x32" href="${FAVICON_HREF}">` +
  `<link rel="icon" type="image/svg+xml" sizes="any" href="${TAB_ICON_HREF}">`;

/** The header brand's mark, ahead of the product name. Both marks are in the
 * page; the stylesheet shows the one that matches :root.dark. */
export const BRAND_MARK_HTML =
  `<img class="brand-mark" src="${BRAND_MARK_HREF}" alt="" width="24" height="24">` +
  `<img class="brand-mark brand-mark-dark" src="${BRAND_MARK_DARK_HREF}" alt="" width="24" height="24">`;
