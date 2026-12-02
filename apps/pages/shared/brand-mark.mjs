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
<path d="M392.75 152Q404 152 404 160.25Q404 152 415.25 152M404 160.25V191.75M392.75 200Q404 200 404 191.75Q404 200 415.25 200" stroke="#00B386" stroke-width="6.75" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M106.188 208Q124 208 124 221.062Q124 208 141.812 208M124 221.062V270.938M106.188 284Q124 284 124 270.938Q124 284 141.812 284" stroke="#1E9BEA" stroke-width="10.6875" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M314.312 322Q334 322 334 336.438Q334 322 353.688 322M334 336.438V391.562M314.312 406Q334 406 334 391.562Q334 406 353.688 406" stroke="#E5DD1C" stroke-width="11.8125" stroke-linecap="round" stroke-linejoin="round"/>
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
<path d="M392.75 152Q404 152 404 160.25Q404 152 415.25 152M404 160.25V191.75M392.75 200Q404 200 404 191.75Q404 200 415.25 200" stroke="#00B386" stroke-width="6.75" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M106.188 208Q124 208 124 221.062Q124 208 141.812 208M124 221.062V270.938M106.188 284Q124 284 124 270.938Q124 284 141.812 284" stroke="#1E9BEA" stroke-width="10.6875" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M314.312 322Q334 322 334 336.438Q334 322 353.688 322M334 336.438V391.562M314.312 406Q334 406 334 391.562Q334 406 353.688 406" stroke="#E5DD1C" stroke-width="11.8125" stroke-linecap="round" stroke-linejoin="round"/>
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
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABmJLR0QA/wD/AP+gvaeTAAADeUlEQVRYhe2WX2hbVRzHPyc3a5K5NWuYWtt0dvXqNtlswdlZBNmr6ENpp4z5F4cM8cWNSVF8UPBFwQkbwjYYvqy+teqwUAU11n9pZax/lq7tGutsY1Co6ZKmzb25uceHrjGZ9y63Wasv+z7ce37n/H7f75fzOwcO3ML/DGE1qaqqJ6PLQ1LKA8BOELeVRy/TwEUhRafXK05PTk5qJQ0Eg/fVSmH2gGwsT9QGQg4K0/3EzMxEzNaAqqqeRY3+VRcvMOGrcD1cuBOuwvWMLg+tmTiAFE0LGflS4VSRASnF02smfg1CUKThLl6W91sV7d37KEePvEpDw1ZMM8fY2ASBQIBgsAZFUZi4PMnw8AjnzvXww48/lfKws8hQYVBbd4+0qnjqyXaOvf9uKWIAurs/48jRDgzDAEDbdhf61jvZ8M1FhLY0F5uO5nWVwuJKf+AtS1ax9Gl8YBeapnP8xIdoukZ9/d0AJObmMLJZPB4PO3Zsx+fz0df3PQDu2XmMYICK6B95ulQy8fbyuOgM2CESucTZzo8B0HWNYx8cJxT6Lr/e1fUJu5sfobf3SwAOvvg8t2/e7ITa3oCovhfhr0bUNcI6b0midHqB1zrewDRN3G43LS17gKUWmN4KpMdtWWdrQCrrcO17B7FlV0nxZSQSc6RSKQD8fj8AnvE4G3sH8/13bIDYKDI+jrzQA9mMIwPND+3OC09N/eqoxtEZKIWqqira21o5dfIEALHY7/QP/Oyo1roxK0R7Wyvtba0A5HI5Ol5/k2w266jW/hA2Pg53NCAeOwzrKx2RXbnyG88+d5BQqM9RPtxgB+TIF8ihHnC5wTSAWsu80dFLnDp9hl+mphgaGsE0TcfiNzSwJFrwt8H0TIyu7k8BqKmGxFXJeq/AyEmuJi2fGw4NlIHt23K88IzJX7Nw8ozy3xv4+luFhno4PygYu+zsgq3KNbwZXL8D88AGq8R0eoFweID0QhqAeDxOODzA+PjEigQFJK+L/0FtndoPsnlFjAVQFDj8isGFYcFXIcUuLRybjrYsB0UtEFKeLVccYP++HPNpeLBJ0tJsfR2lpLNIszBQVdWzqJthpGi6GSO2EHJw00bfnkgkolsagGvPcpfx+aqbsHmW/6tRyeRsakuw5qPFjPGnEASATUBFmbLzCM5LyXtVlb6Xo9GxuTJ5bmHt8DcJZkIVftPjCAAAAABJRU5ErkJggg==";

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
