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
<title>nteract studio</title>
<!-- A reversed pilcrow, read as a P, on a slate tile, with three collaborators' text cursors in
     the notebook colors. -->
<rect x="48" y="48" width="416" height="416" rx="96" fill="#1B1D23"/>
<g transform="matrix(-1 0 0 1 512 0)" fill="#FFFFFF">
<path fill-rule="evenodd" d="M262 132H234A81 81 0 0 0 234 294H262ZM231 172A41 41 0 0 0 231 254Z"/>
<rect x="234" y="132" width="124" height="36"/>
<rect x="245" y="132" width="34" height="248"/>
<rect x="305" y="132" width="34" height="248"/>
</g>
<path d="M389 150.0Q404 150.0 404 161.0Q404 150.0 419 150.0M404 161.0V191.0M389 202.0Q404 202.0 404 191.0Q404 202.0 419 202.0" stroke="#00B386" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M125 218.0Q140 218.0 140 229.0Q140 218.0 155 218.0M140 229.0V271.0M125 282.0Q140 282.0 140 271.0Q140 282.0 155 282.0" stroke="#1E9BEA" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M285 313.0Q300 313.0 300 324.0Q300 313.0 315 313.0M300 324.0V366.0M285 377.0Q300 377.0 300 366.0Q300 377.0 315 377.0" stroke="#E5DD1C" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
`;

export const BRAND_MARK_DARK_SVG = `<svg width="512" height="512" viewBox="0 0 512 512" fill="none" xmlns="http://www.w3.org/2000/svg">
<title>nteract studio — dark mode</title>
<!-- pages-logo.svg with a faint edge, so the tile keeps its shape on a dark surface. -->
<rect x="48" y="48" width="416" height="416" rx="96" fill="#1B1D23" stroke="#FFFFFF" stroke-opacity="0.16" stroke-width="6"/>
<g transform="matrix(-1 0 0 1 512 0)" fill="#FFFFFF">
<path fill-rule="evenodd" d="M262 132H234A81 81 0 0 0 234 294H262ZM231 172A41 41 0 0 0 231 254Z"/>
<rect x="234" y="132" width="124" height="36"/>
<rect x="245" y="132" width="34" height="248"/>
<rect x="305" y="132" width="34" height="248"/>
</g>
<path d="M389 150.0Q404 150.0 404 161.0Q404 150.0 419 150.0M404 161.0V191.0M389 202.0Q404 202.0 404 191.0Q404 202.0 419 202.0" stroke="#00B386" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M125 218.0Q140 218.0 140 229.0Q140 218.0 155 218.0M140 229.0V271.0M125 282.0Q140 282.0 140 271.0Q140 282.0 155 282.0" stroke="#1E9BEA" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M285 313.0Q300 313.0 300 324.0Q300 313.0 315 313.0M300 324.0V366.0M285 377.0Q300 377.0 300 366.0Q300 377.0 315 377.0" stroke="#E5DD1C" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
`;

/** @param {string} svg */
const svgDataUrl = (svg) => `data:image/svg+xml,${encodeURIComponent(svg)}`;

export const BRAND_MARK_HREF = svgDataUrl(BRAND_MARK_SVG);
export const BRAND_MARK_DARK_HREF = svgDataUrl(BRAND_MARK_DARK_SVG);

/**
 * An SVG's children, without its root element or title.
 * @param {string} svg
 */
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
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABmJLR0QA/wD/AP+gvaeTAAADO0lEQVRYhe2WS2gTaxiGn78JTWJrx8S6MfFSDWJbPRWp1aKIOzcuSosuFC0oImd3EKUoLvTsPHAUFEEL4sa6EKwoCuKq1lsaL9RLr6ZGbXMKHrQlMbW5zPwu1Jop08wYEtz4Lob5/v/73vfl+y8z8Bu/GMJo0O/3OyaTcp+UcjuwAkRJbvQyDrwUUrQ5naI1FAolTA34fMu8Umg3QdbkJjoDhOwWmn3LyMhgZEYDfr/f8TlBV97FM0y4iovWZXaiKHN+Min3FUwcQIpVE5Nyb+aQzoCUYkfBxL9BCHQadv20rDIq2rRpIwf2/8WSJRVomkp//yAejwefbz42m43BVyGeP3/B9es3uf/goZmHFTpDmYF3wVJpVLFtaxMn/j1uRgxAe/s19h9oIZ1OAxDdshq1fDYld3opDv8PQGR4aErXlllcpniOGrKKr4+aP1aSSCQ5dfoMiWSCxYsXATA2Pk46lcLhcFBZuRyXy0Vn5z0AisPvSS2cy6xAaIouFh079v1dtwdmQk9PHxfbLgGQTCY4cfIUHR13p+avXLlKbd16bt26DcCe3c3MKy+3Qm3NgBXE4xMcbDmMpmnY7Xbq69cCENtcg6qUkKyYZ1hnNxz9BuGrRlTUIZHwscvUxNjYOLFYDEVRUBQFgLIbT7PWZO2AHOkB12wIXjYVB6hbUzslHA6/sVRjvgRqCqmms6a43W6aGhs4d/Y0AJHIf3QFH1kykHUJABCG3ysdmhobaGpsAEBVVVoOHSGVSlkykL0D3iooLUdsaLZE9vbtO3bu2kNHR6elfDDrQKQXLfL31/fqSsOU3t4+zrWe53U4zLNnL9A0zbI45OEYDo9EGBhop772Kbt3Wmt7Xg0AvOwpwm6TtF3+ebq8XUSqBqpqvmELZkAISwfG1MCnmRLj8QkCgSDBR48BGB0dJRAIMjAwSHWVRmkpNG/Pfl8ACIhOi3/Au8DfBbLOsv3cEIgMD9V/D3QdEFJeLLA4UtKWGesMOJ2iFSG7C6YuZLdbcbbqhqbn+HzLvLIofQMpVuVb3Oi33DY9Lxr9EFvom3/h82T6vRB4gDlAcY6ynxA8kZJ/3GWuP4eG+sdz5PmNwuELZ/4gmQ3QsW0AAAAASUVORK5CYII=";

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
