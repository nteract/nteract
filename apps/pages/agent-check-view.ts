import * as lucide from "lucide-react";
import { maplibreExports, standardImports, viewComponents } from "./shared/widget-imports.ts";
import { OUTPUT_STYLE_VARIABLES } from "@nteract/output-frame/context";
import { JSX_TRANSFORM } from "./.output-dist/jsx-transform.mjs";

/** Public route serving the standalone zero-dependency Node dry-runner for Pages views. */
export const CHECK_VIEW_PATH = "/llms/check-view.mjs";

/**
 * Returns the standalone Node ESM script that agents download from
 * `/llms/check-view.mjs` to dry-run a Pages JavaScript view locally
 * without a browser. Standard library names and host CSS variables are
 * interpolated from this build so the runner stays aligned with the host.
 */
declare const __PAGES_LUCIDE_EXPORTS__: string;
const lucideExports = (
  typeof __PAGES_LUCIDE_EXPORTS__ === "string"
    ? __PAGES_LUCIDE_EXPORTS__.split(" ")
    : Object.keys(lucide)
)
  .filter((name) => name !== "default" && /^[a-zA-Z_$][\w$]*$/.test(name))
  .join(" ");

const LOADER_HOOK_SOURCE = `
let cfg = { libraries: [], imports: {}, files: [], userUrls: [], allowNetwork: false };

export function initialize(data) {
  cfg = data;
}

const PLOT_EXPORTS = "Area Arrow BarX BarY Cell Contour Density Dot Frame Geo Hexgrid Image Line Link Mark Raster Rect RuleX RuleY Text TickX TickY Tip Vector WaffleX WaffleY area areaX areaY arrow auto autoSpec axisFx axisFy axisX axisY barX barY bin binX binY bollinger bollingerX bollingerY boxX boxY cell cellX cellY centroid circle cluster column contour crosshair crosshairX crosshairY delaunayLink delaunayMesh density differenceX differenceY dodgeX dodgeY dot dotX dotY filter find formatIsoDate formatMonth formatNumber formatWeekday frame geo geoCentroid graticule gridFx gridFy gridX gridY group groupX groupY groupZ hexagon hexbin hexgrid hull identity image indexOf initializer interpolateNearest interpolateNone interpolatorBarycentric interpolatorRandomWalk legend line lineX lineY linearRegressionX linearRegressionY link map mapX mapY marks normalize normalizeX normalizeY numberInterval plot pointer pointerX pointerY raster rect rectX rectY reverse ruleX ruleY scale select selectFirst selectLast selectMaxX selectMaxY selectMinX selectMinY shiftX shiftY shuffle sort sphere spike stackX stackX1 stackX2 stackY stackY1 stackY2 text textX textY tickX tickY timeInterval tip transform tree treeLink treeNode utcInterval valueof vector vectorX vectorY voronoi voronoiMesh waffleX waffleY window windowX windowY".split(" ");
const D3_EXPORTS = "Adder Delaunay FormatSpecifier InternMap InternSet Node Path Voronoi ZoomTransform active arc area areaRadial ascending autoType axisBottom axisLeft axisRight axisTop bin bisect bisectCenter bisectLeft bisectRight bisector blob blur blur2 blurImage brush brushSelection brushX brushY buffer chord chordDirected chordTranspose cluster color contourDensity contours count create creator cross csv csvFormat csvFormatBody csvFormatRow csvFormatRows csvFormatValue csvParse csvParseRows cubehelix cumsum curveBasis curveBasisClosed curveBasisOpen curveBumpX curveBumpY curveBundle curveCardinal curveCardinalClosed curveCardinalOpen curveCatmullRom curveCatmullRomClosed curveCatmullRomOpen curveLinear curveLinearClosed curveMonotoneX curveMonotoneY curveNatural curveStep curveStepAfter curveStepBefore descending deviation difference disjoint dispatch drag dragDisable dragEnable dsv dsvFormat easeBack easeBackIn easeBackInOut easeBackOut easeBounce easeBounceIn easeBounceInOut easeBounceOut easeCircle easeCircleIn easeCircleInOut easeCircleOut easeCubic easeCubicIn easeCubicInOut easeCubicOut easeElastic easeElasticIn easeElasticInOut easeElasticOut easeExp easeExpIn easeExpInOut easeExpOut easeLinear easePoly easePolyIn easePolyInOut easePolyOut easeQuad easeQuadIn easeQuadInOut easeQuadOut easeSin easeSinIn easeSinInOut easeSinOut every extent fcumsum filter flatGroup flatRollup forceCenter forceCollide forceLink forceManyBody forceRadial forceSimulation forceX forceY format formatDefaultLocale formatLocale formatPrefix formatSpecifier fsum geoAlbers geoAlbersUsa geoArea geoAzimuthalEqualArea geoAzimuthalEqualAreaRaw geoAzimuthalEquidistant geoAzimuthalEquidistantRaw geoBounds geoCentroid geoCircle geoClipAntimeridian geoClipCircle geoClipExtent geoClipRectangle geoConicConformal geoConicConformalRaw geoConicEqualArea geoConicEqualAreaRaw geoConicEquidistant geoConicEquidistantRaw geoContains geoDistance geoEqualEarth geoEqualEarthRaw geoEquirectangular geoEquirectangularRaw geoGnomonic geoGnomonicRaw geoGraticule geoGraticule10 geoIdentity geoInterpolate geoLength geoMercator geoMercatorRaw geoNaturalEarth1 geoNaturalEarth1Raw geoOrthographic geoOrthographicRaw geoPath geoProjection geoProjectionMutator geoRotation geoStereographic geoStereographicRaw geoStream geoTransform geoTransverseMercator geoTransverseMercatorRaw gray greatest greatestIndex group groupSort groups hcl hierarchy histogram hsl html image index indexes interpolate interpolateArray interpolateBasis interpolateBasisClosed interpolateBlues interpolateBrBG interpolateBuGn interpolateBuPu interpolateCividis interpolateCool interpolateCubehelix interpolateCubehelixDefault interpolateCubehelixLong interpolateDate interpolateDiscrete interpolateGnBu interpolateGreens interpolateGreys interpolateHcl interpolateHclLong interpolateHsl interpolateHslLong interpolateHue interpolateInferno interpolateLab interpolateMagma interpolateNumber interpolateNumberArray interpolateObject interpolateOrRd interpolateOranges interpolatePRGn interpolatePiYG interpolatePlasma interpolatePuBu interpolatePuBuGn interpolatePuOr interpolatePuRd interpolatePurples interpolateRainbow interpolateRdBu interpolateRdGy interpolateRdPu interpolateRdYlBu interpolateRdYlGn interpolateReds interpolateRgb interpolateRgbBasis interpolateRgbBasisClosed interpolateRound interpolateSinebow interpolateSpectral interpolateString interpolateTransformCss interpolateTransformSvg interpolateTurbo interpolateViridis interpolateWarm interpolateYlGn interpolateYlGnBu interpolateYlOrBr interpolateYlOrRd interpolateZoom interrupt intersection interval isoFormat isoParse json lab lch least leastIndex line lineRadial link linkHorizontal linkRadial linkVertical local map matcher max maxIndex mean median medianIndex merge min minIndex mode namespace namespaces nice now pack packEnclose packSiblings pairs partition path pathRound permute pie piecewise pointRadial pointer pointers polygonArea polygonCentroid polygonContains polygonHull polygonLength precisionFixed precisionPrefix precisionRound quadtree quantile quantileIndex quantileSorted quantize quickselect radialArea radialLine randomBates randomBernoulli randomBeta randomBinomial randomCauchy randomExponential randomGamma randomGeometric randomInt randomIrwinHall randomLcg randomLogNormal randomLogistic randomNormal randomPareto randomPoisson randomUniform randomWeibull range rank reduce reverse rgb ribbon ribbonArrow rollup rollups scaleBand scaleDiverging scaleDivergingLog scaleDivergingPow scaleDivergingSqrt scaleDivergingSymlog scaleIdentity scaleImplicit scaleLinear scaleLog scaleOrdinal scalePoint scalePow scaleQuantile scaleQuantize scaleRadial scaleSequential scaleSequentialLog scaleSequentialPow scaleSequentialQuantile scaleSequentialSqrt scaleSequentialSymlog scaleSqrt scaleSymlog scaleThreshold scaleTime scaleUtc scan schemeAccent schemeBlues schemeBrBG schemeBuGn schemeBuPu schemeCategory10 schemeDark2 schemeGnBu schemeGreens schemeGreys schemeObservable10 schemeOrRd schemeOranges schemePRGn schemePaired schemePastel1 schemePastel2 schemePiYG schemePuBu schemePuBuGn schemePuOr schemePuRd schemePurples schemeRdBu schemeRdGy schemeRdPu schemeRdYlBu schemeRdYlGn schemeReds schemeSet1 schemeSet2 schemeSet3 schemeSpectral schemeTableau10 schemeYlGn schemeYlGnBu schemeYlOrBr schemeYlOrRd select selectAll selection selector selectorAll shuffle shuffler some sort stack stackOffsetDiverging stackOffsetExpand stackOffsetNone stackOffsetSilhouette stackOffsetWiggle stackOrderAppearance stackOrderAscending stackOrderDescending stackOrderInsideOut stackOrderNone stackOrderReverse stratify style subset sum superset svg symbol symbolAsterisk symbolCircle symbolCross symbolDiamond symbolDiamond2 symbolPlus symbolSquare symbolSquare2 symbolStar symbolTimes symbolTriangle symbolTriangle2 symbolWye symbolX symbols symbolsFill symbolsStroke text thresholdFreedmanDiaconis thresholdScott thresholdSturges tickFormat tickIncrement tickStep ticks timeDay timeDays timeFormat timeFormatDefaultLocale timeFormatLocale timeFriday timeFridays timeHour timeHours timeInterval timeMillisecond timeMilliseconds timeMinute timeMinutes timeMonday timeMondays timeMonth timeMonths timeParse timeSaturday timeSaturdays timeSecond timeSeconds timeSunday timeSundays timeThursday timeThursdays timeTickInterval timeTicks timeTuesday timeTuesdays timeWednesday timeWednesdays timeWeek timeWeeks timeYear timeYears timeout timer timerFlush transition transpose tree treemap treemapBinary treemapDice treemapResquarify treemapSlice treemapSliceDice treemapSquarify tsv tsvFormat tsvFormatBody tsvFormatRow tsvFormatRows tsvFormatValue tsvParse tsvParseRows union unixDay unixDays utcDay utcDays utcFormat utcFriday utcFridays utcHour utcHours utcMillisecond utcMilliseconds utcMinute utcMinutes utcMonday utcMondays utcMonth utcMonths utcParse utcSaturday utcSaturdays utcSecond utcSeconds utcSunday utcSundays utcThursday utcThursdays utcTickInterval utcTicks utcTuesday utcTuesdays utcWednesday utcWednesdays utcWeek utcWeeks utcYear utcYears variance window xml zip zoom zoomIdentity zoomTransform".split(" ");

const D3_STUB_RUNTIME = [
  "function makeSelection(nodes, parent, enterData) {",
  "  const list = (nodes || []).filter(Boolean);",
  "  const api = {",
  "    _nodes: list,",
  "    _parent: parent || list[0] || null,",
  "    _enterData: enterData || null,",
  "    _nextEnter: [],",
  "    _exitNodes: [],",
  "    node() { return list[0] ?? null; },",
  "    nodes() { return [...list]; },",
  "    empty() { return list.length === 0; },",
  "    size() { return list.length; },",
  "    append(tag) {",
  "      const doc = globalThis.document;",
  "      if (!doc) return makeSelection([]);",
  "      if (enterData) {",
  "        const created = [];",
  "        for (let i = 0; i < enterData.length; i++) {",
  "          const d = enterData[i];",
  "          const name = typeof tag === 'function' ? tag.call(parent, d, i) : tag;",
  "          const el = typeof name === 'string' ? doc.createElement(name) : name;",
  "          if (el) { el.__data__ = d; parent?.appendChild?.(el); created.push(el); }",
  "        }",
  "        return makeSelection(created, parent);",
  "      }",
  "      const created = [];",
  "      for (let i = 0; i < list.length; i++) {",
  "        const n = list[i];",
  "        const name = typeof tag === 'function' ? tag.call(n, n.__data__, i) : tag;",
  "        const el = typeof name === 'string' ? doc.createElement(name) : name;",
  "        if (el) { if ('__data__' in n) el.__data__ = n.__data__; n.appendChild?.(el); created.push(el); }",
  "      }",
  "      return makeSelection(created, parent);",
  "    },",
  "    insert(tag) { return api.append(tag); },",
  "    select(sel) {",
  "      const out = [];",
  "      for (let i = 0; i < list.length; i++) {",
  "        const n = list[i];",
  "        const found = typeof sel === 'string' ? n.querySelector?.(sel) : typeof sel === 'function' ? sel.call(n, n.__data__, i) : sel;",
  "        if (found) { if ('__data__' in n) found.__data__ = n.__data__; out.push(found); }",
  "      }",
  "      return makeSelection(out, list[0] || parent);",
  "    },",
  "    selectAll(sel) {",
  "      const out = [];",
  "      for (let i = 0; i < list.length; i++) {",
  "        const n = list[i];",
  "        const found = typeof sel === 'string' ? (n.querySelectorAll?.(sel) || []) : typeof sel === 'function' ? (sel.call(n, n.__data__, i) || []) : [];",
  "        for (const c of found) out.push(c);",
  "      }",
  "      return makeSelection(out, list[0] || parent);",
  "    },",
  "    data(values) {",
  "      if (arguments.length === 0) return list.map((n) => n.__data__);",
  "      const raw = typeof values === 'function' ? values.call(parent, parent?.__data__) : values;",
  "      const arr = Array.from(raw ?? []);",
  "      const kept = [];",
  "      const exit = [];",
  "      for (let i = 0; i < Math.min(list.length, arr.length); i++) { list[i].__data__ = arr[i]; kept.push(list[i]); }",
  "      for (let i = arr.length; i < list.length; i++) exit.push(list[i]);",
  "      const nextEnter = arr.slice(kept.length);",
  "      const sel = makeSelection(kept, parent);",
  "      sel._nextEnter = nextEnter;",
  "      sel._exitNodes = exit;",
  "      return sel;",
  "    },",
  "    enter() { return makeSelection([], parent, selProxy._nextEnter || []); },",
  "    exit() { return makeSelection(selProxy._exitNodes || [], parent); },",
  "    join(onenter, onupdate, onexit) {",
  "      const enterSel = makeSelection([], parent, selProxy._nextEnter || []);",
  "      const exitSel = makeSelection(selProxy._exitNodes || [], parent);",
  "      const entered = typeof onenter === 'function' ? onenter(enterSel) : enterSel.append(onenter);",
  "      const updated = typeof onupdate === 'function' ? onupdate(selProxy) : selProxy;",
  "      if (typeof onexit === 'function') onexit(exitSel); else exitSel.remove();",
  "      const merged = [...(updated?.nodes?.() || list), ...(entered?.nodes?.() || [])];",
  "      return makeSelection(merged, parent);",
  "    },",
  "    attr(name, value) {",
  "      if (arguments.length < 2) return list[0]?.getAttribute?.(name) ?? null;",
  "      for (let i = 0; i < list.length; i++) {",
  "        const n = list[i];",
  "        const v = typeof value === 'function' ? value.call(n, n.__data__, i) : value;",
  "        if (v == null) n.removeAttribute?.(name); else n.setAttribute?.(name, String(v));",
  "      }",
  "      return selProxy;",
  "    },",
  "    style(name, value) {",
  "      if (arguments.length < 2) return list[0]?.style?.getPropertyValue?.(name) ?? '';",
  "      for (let i = 0; i < list.length; i++) {",
  "        const n = list[i];",
  "        const v = typeof value === 'function' ? value.call(n, n.__data__, i) : value;",
  "        if (v == null) n.style?.removeProperty?.(name); else n.style?.setProperty?.(name, String(v));",
  "      }",
  "      return selProxy;",
  "    },",
  "    property(name, value) {",
  "      if (arguments.length < 2) return list[0]?.[name];",
  "      for (let i = 0; i < list.length; i++) {",
  "        const n = list[i];",
  "        const v = typeof value === 'function' ? value.call(n, n.__data__, i) : value;",
  "        n[name] = v;",
  "      }",
  "      return selProxy;",
  "    },",
  "    text(value) {",
  "      if (arguments.length === 0) return list[0]?.textContent ?? '';",
  "      for (let i = 0; i < list.length; i++) {",
  "        const n = list[i];",
  "        const v = typeof value === 'function' ? value.call(n, n.__data__, i) : value;",
  "        n.textContent = v == null ? '' : String(v);",
  "      }",
  "      return selProxy;",
  "    },",
  "    html(value) {",
  "      if (arguments.length === 0) return list[0]?.innerHTML ?? '';",
  "      for (let i = 0; i < list.length; i++) {",
  "        const n = list[i];",
  "        const v = typeof value === 'function' ? value.call(n, n.__data__, i) : value;",
  "        n.innerHTML = v == null ? '' : String(v);",
  "      }",
  "      return selProxy;",
  "    },",
  "    classed(names, value) {",
  "      const parts = String(names).trim().split(/\\\\s+/).filter(Boolean);",
  "      if (arguments.length < 2) return parts.every((c) => list[0]?.classList?.contains?.(c));",
  "      for (let i = 0; i < list.length; i++) {",
  "        const n = list[i];",
  "        const on = Boolean(typeof value === 'function' ? value.call(n, n.__data__, i) : value);",
  "        for (const c of parts) n.classList?.toggle?.(c, on);",
  "      }",
  "      return selProxy;",
  "    },",
  "    on(type, fn, options) {",
  "      const key = String(type);",
  "      const ev = key.split('.')[0];",
  "      if (!ev) return selProxy;",
  "      if (arguments.length < 2) return list[0]?.__d3Listeners?.get(key)?.fn;",
  "      for (const n of list) {",
  "        n.__d3Listeners ??= new Map();",
  "        const prev = n.__d3Listeners.get(key);",
  "        if (prev) { n.removeEventListener?.(ev, prev.wrap, prev.options); n.__d3Listeners.delete(key); }",
  "        if (typeof fn === 'function') {",
  "          const wrap = (e) => fn.call(n, e, n.__data__);",
  "          n.addEventListener?.(ev, wrap, options);",
  "          n.__d3Listeners.set(key, { fn, wrap, options });",
  "        }",
  "      }",
  "      return selProxy;",
  "    },",
  "    each(fn) { for (let i = 0; i < list.length; i++) fn.call(list[i], list[i].__data__, i, list); return selProxy; },",
  "    call(fn, ...args) { if (typeof fn === 'function') fn(selProxy, ...args); return selProxy; },",
  "    remove() { for (const n of list) n.remove?.(); return selProxy; },",
  "    datum(value) {",
  "      if (arguments.length === 0) return list[0]?.__data__;",
  "      for (let i = 0; i < list.length; i++) list[i].__data__ = typeof value === 'function' ? value.call(list[i], list[i].__data__, i) : value;",
  "      return selProxy;",
  "    },",
  "    filter(fn) {",
  "      const kept = typeof fn === 'function' ? list.filter((n, i) => fn.call(n, n.__data__, i)) : list.filter((n) => n.matches?.(fn));",
  "      return makeSelection(kept, parent);",
  "    },",
  "    merge(other) { return makeSelection([...list, ...(other?.nodes?.() || [])], parent); },",
  "    transition() { return selProxy; },",
  "    duration() { return selProxy; },",
  "    delay() { return selProxy; },",
  "    ease() { return selProxy; },",
  "    lower() { return selProxy; },",
  "    raise() { return selProxy; },",
  "    order() { return selProxy; },",
  "    sort() { return selProxy; },",
  "    [Symbol.iterator]() { return list[Symbol.iterator](); },",
  "  };",
  "  const selProxy = new Proxy(api, {",
  "    get(target, prop) {",
  "      if (prop in target) return target[prop];",
  "      if (prop === 'then' || typeof prop === 'symbol') return undefined;",
  "      return () => selProxy;",
  "    },",
  "  });",
  "  return selProxy;",
  "}",
  "const _values = (iter, acc) => { const out = []; let i = 0; for (const d of iter ?? []) { const v = acc ? acc(d, i++) : d; if (v != null && v === v) out.push(v); } return out; };",
  "const _d3Overrides = {",
  "  select(target) {",
  "    if (typeof target === 'string') { const el = globalThis.document?.querySelector(target); return makeSelection(el ? [el] : []); }",
  "    return makeSelection(target ? [target] : []);",
  "  },",
  "  selectAll(target) {",
  "    if (typeof target === 'string') return makeSelection(globalThis.document?.querySelectorAll(target) ?? []);",
  "    return makeSelection(Array.isArray(target) ? target : target ? [target] : []);",
  "  },",
  "  create(tag) { const el = globalThis.document?.createElement(tag); return makeSelection(el ? [el] : []); },",
  "  ascending(a, b) { return a == null || b == null ? NaN : a < b ? -1 : a > b ? 1 : a >= b ? 0 : NaN; },",
  "  descending(a, b) { return a == null || b == null ? NaN : b < a ? -1 : b > a ? 1 : b >= a ? 0 : NaN; },",
  "  range(start, stop, step) {",
  "    if (stop === undefined) { stop = +start; start = 0; step = 1; }",
  "    else { start = +start; stop = +stop; step = step === undefined ? 1 : +step; }",
  "    const n = Math.max(0, Math.ceil((stop - start) / step)) | 0;",
  "    return Array.from({ length: n }, (_, i) => start + i * step);",
  "  },",
  "  min(iter, acc) { const v = _values(iter, acc); return v.length ? v.reduce((a, b) => (b < a ? b : a)) : undefined; },",
  "  max(iter, acc) { const v = _values(iter, acc); return v.length ? v.reduce((a, b) => (b > a ? b : a)) : undefined; },",
  "  extent(iter, acc) { const v = _values(iter, acc); if (!v.length) return [undefined, undefined]; let lo = v[0], hi = v[0]; for (const x of v) { if (x < lo) lo = x; if (x > hi) hi = x; } return [lo, hi]; },",
  "  sum(iter, acc) { let s = 0; for (const x of _values(iter, acc)) s += +x; return s; },",
  "  mean(iter, acc) { const v = _values(iter, acc); return v.length ? v.reduce((a, b) => a + +b, 0) / v.length : undefined; },",
  "  median(iter, acc) { const v = _values(iter, acc).map(Number).sort((a, b) => a - b); if (!v.length) return undefined; const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; },",
  "  group(iter, ...keys) {",
  "    const build = (items, depth) => {",
  "      const m = new Map();",
  "      const fn = keys[depth];",
  "      for (const d of items) { const k = fn(d); if (!m.has(k)) m.set(k, []); m.get(k).push(d); }",
  "      if (depth + 1 < keys.length) for (const [k, v] of m) m.set(k, build(v, depth + 1));",
  "      return m;",
  "    };",
  "    return keys.length ? build(Array.from(iter ?? []), 0) : new Map();",
  "  },",
  "  groups(iter, ...keys) {",
  "    const toArr = (m) => [...m].map(([k, v]) => [k, v instanceof Map ? toArr(v) : v]);",
  "    return toArr(_d3Overrides.group(iter, ...keys));",
  "  },",
  "  flatGroup(iter, ...keys) {",
  "    const out = [];",
  "    const walk = (map, prefix) => { for (const [k, v] of map) { if (v instanceof Map) walk(v, [...prefix, k]); else out.push([...prefix, k, v]); } };",
  "    walk(_d3Overrides.group(iter, ...keys), []);",
  "    return out;",
  "  },",
  "  rollup(iter, reduce, ...keys) {",
  "    const map = _d3Overrides.group(iter, ...keys);",
  "    const fold = (m) => { const out = new Map(); for (const [k, v] of m) out.set(k, v instanceof Map ? fold(v) : reduce(v)); return out; };",
  "    return fold(map);",
  "  },",
  "  rollups(iter, reduce, ...keys) {",
  "    const toArr = (m) => [...m].map(([k, v]) => [k, v instanceof Map ? toArr(v) : v]);",
  "    return toArr(_d3Overrides.rollup(iter, reduce, ...keys));",
  "  },",
  "  ticks(start, stop, count) {",
  "    const n = Math.max(1, Math.round(count ?? 5));",
  "    if (start === stop) return [start];",
  "    const step = (stop - start) / n;",
  "    return Array.from({ length: n + 1 }, (_, i) => start + i * step);",
  "  },",
  "  bisector(f) {",
  "    const acc = typeof f === 'function' ? f : (d) => d;",
  "    const left = (a, x, lo = 0, hi = a.length) => { while (lo < hi) { const mid = (lo + hi) >>> 1; if (acc(a[mid]) < x) lo = mid + 1; else hi = mid; } return lo; };",
  "    const right = (a, x, lo = 0, hi = a.length) => { while (lo < hi) { const mid = (lo + hi) >>> 1; if (acc(a[mid]) <= x) lo = mid + 1; else hi = mid; } return lo; };",
  "    return { left, right, center: left };",
  "  },",
  "  stack() {",
  "    let ks = []; let valFn = (d, k) => Number(d?.[k]) || 0;",
  "    const gen = (data) => {",
  "      const rows = Array.from(data ?? []);",
  "      const list = typeof ks === 'function' ? ks(rows) : ks;",
  "      const totals = rows.map(() => 0);",
  "      return list.map((k, idx) => {",
  "        const series = rows.map((d, i) => { const y0 = totals[i]; const y1 = y0 + valFn(d, k, i, rows); totals[i] = y1; return Object.assign([y0, y1], { data: d }); });",
  "        return Object.assign(series, { key: k, index: idx });",
  "      });",
  "    };",
  "    gen.keys = (k) => (k === undefined ? ks : ((ks = k), gen));",
  "    gen.value = (v) => (v === undefined ? valFn : ((valFn = v), gen));",
  "    gen.order = () => gen; gen.offset = () => gen;",
  "    return gen;",
  "  },",
  "  color(s) {",
  "    const base = { r: 0, g: 0, b: 0, opacity: 1, displayable: () => true, formatHex: () => '#000000', formatHex8: () => '#000000ff', formatRgb: () => 'rgb(0, 0, 0)', formatHsl: () => 'hsl(0, 0%, 0%)', toString: () => String(s ?? '#000000') };",
  "    const self = new Proxy(base, {",
  "      get(t, prop) {",
  "        if (prop in t) return t[prop];",
  "        if (prop === 'then' || typeof prop === 'symbol') return undefined;",
  "        if (prop === 'copy') return (values) => Object.assign(_d3Overrides.color(s), values);",
  "        return () => self;",
  "      },",
  "    });",
  "    return self;",
  "  },",
  "  rgb(r, g, b, opacity = 1) { const s = typeof r === 'string' ? r : 'rgb(' + [r ?? 0, g ?? 0, b ?? 0].join(', ') + ')'; const c = _d3Overrides.color(s); c.opacity = opacity; return c; },",
  "};",
];

function stubModule(specifier) {
  const isPlot = specifier === "@observablehq/plot";
  const isD3 = specifier === "d3";
  const isPlotly = specifier === "plotly.js";
  const lines = [
    "function makePlotFigure() {",
    "  if (!globalThis.document) return makeProxy('@observablehq/plot.figure');",
    "  const fig = globalThis.document.createElement('figure');",
    "  fig.legend = () => globalThis.document.createElement('div');",
    "  fig.scale = () => makeProxy('@observablehq/plot.scale');",
    "  return fig;",
    "}",
    "function makeProxy(label) {",
    "  const target = function (...args) { return makeProxy(label); };",
    "  return new Proxy(target, {",
    "    get(_, prop) {",
    '      if (prop === Symbol.toPrimitive) return (hint) => (hint === "number" ? 0 : "");',
    "      if (prop === Symbol.iterator) return function* () {};",
    '      if (prop === "then") return undefined;',
    '      if (prop === "__esModule") return true;',
    ...(isPlot ? ['      if (prop === "plot") return () => makePlotFigure();'] : []),
    '      return makeProxy(label + "." + String(prop));',
    "    },",
    "  });",
    "}",
    "const baseProxy = makeProxy(" + JSON.stringify(specifier) + ");",
  ];
  if (isD3) {
    lines.push(...D3_STUB_RUNTIME);
    lines.push(
      "const p = new Proxy(baseProxy, { get(t, prop) { return Object.prototype.hasOwnProperty.call(_d3Overrides, prop) ? _d3Overrides[prop] : t[prop]; } });",
    );
  } else if (isPlot) {
    lines.push(
      'const _validStackOffsets = new Set(["normalize", "center", "silhouette", "wiggle", "expand"]);',
      "function _warnPlot(msg) {",
      '  const list = globalThis[Symbol.for("pages.checkView.warnings")];',
      "  if (Array.isArray(list) && !list.includes(msg)) list.push(msg);",
      "}",
      "function _checkStack(name) {",
      "  return (...args) => {",
      "    for (const arg of args) {",
      '      if (!arg || typeof arg !== "object" || Array.isArray(arg)) continue;',
      '      if (!("offset" in arg)) continue;',
      "      const offset = arg.offset;",
      '      if (offset === undefined || offset === null || typeof offset === "function") continue;',
      '      if (typeof offset === "string" && _validStackOffsets.has(offset.toLowerCase())) continue;',
      '      throw new Error("unknown offset: " + String(offset));',
      "    }",
      '    return makeProxy("@observablehq/plot." + name);',
      "  };",
      "}",
      "function _checkText(name) {",
      "  return (...args) => {",
      "    const opts = args.length >= 2 ? args[1] : args[0];",
      '    if (opts && typeof opts === "object" && !Array.isArray(opts)) {',
      '      for (const prop of ["dx", "dy"]) {',
      '        if (typeof opts[prop] === "function") {',
      '          _warnPlot("Plot." + name + ": " + prop + " must be a constant number, not a function.");',
      "        }",
      "      }",
      "    }",
      '    return makeProxy("@observablehq/plot." + name);',
      "  };",
      "}",
      "function _checkBandDates(name, axis) {",
      "  return (...args) => {",
      "    const data = args.length >= 2 ? args[0] : null;",
      "    const opts = args.length >= 2 ? args[1] : args[0];",
      '    if (data && typeof data[Symbol.iterator] === "function" && opts && typeof opts === "object" && !Array.isArray(opts)) {',
      "      const channel = opts[axis];",
      "      let idx = 0;",
      "      for (const row of data) {",
      "        if (idx >= 25) break;",
      "        let val;",
      "        try {",
      '          val = typeof channel === "function" ? channel(row, idx) : typeof channel === "string" && row && typeof row === "object" ? row[channel] : undefined;',
      "        } catch {",
      "          idx++;",
      "          continue;",
      "        }",
      "        idx++;",
      "        if (val instanceof Date) {",
      '          _warnPlot("Plot." + name + ": " + axis + " contains Date values on a band scale. Format as YYYY-MM-DD strings (d instanceof Date ? d.toISOString().slice(0, 10) : String(d)) or use Plot.rectY/rectX with an interval and utc scale.");',
      "          break;",
      "        }",
      "      }",
      "    }",
      '    return makeProxy("@observablehq/plot." + name);',
      "  };",
      "}",
      "const _plotOverrides = {",
      "  plot: () => makePlotFigure(),",
      '  barX: _checkBandDates("barX", "y"),',
      '  barY: _checkBandDates("barY", "x"),',
      '  stackX: _checkStack("stackX"),',
      '  stackX1: _checkStack("stackX1"),',
      '  stackX2: _checkStack("stackX2"),',
      '  stackY: _checkStack("stackY"),',
      '  stackY1: _checkStack("stackY1"),',
      '  stackY2: _checkStack("stackY2"),',
      '  text: _checkText("text"),',
      '  textX: _checkText("textX"),',
      '  textY: _checkText("textY"),',
      "};",
      "const p = new Proxy(baseProxy, { get(t, prop) { return Object.prototype.hasOwnProperty.call(_plotOverrides, prop) ? _plotOverrides[prop] : t[prop]; } });",
    );
  } else if (isPlotly) {
    lines.push(
      "function _resolvePlotlyTarget(target) {",
      "  if (typeof target === 'string') return globalThis.document?.getElementById?.(target) ?? null;",
      "  return target ?? null;",
      "}",
      "function _mountPlotly(target) {",
      "  const host = _resolvePlotlyTarget(target);",
      "  if (host && globalThis.document) {",
      "    if (!host.querySelector?.('.js-plotly-plot')) {",
      "      const plotDiv = globalThis.document.createElement('div');",
      "      plotDiv.className = 'js-plotly-plot';",
      "      host.appendChild?.(plotDiv);",
      "    }",
      "  }",
      "  return Promise.resolve(host ?? target);",
      "}",
      "function _purgePlotly(target) {",
      "  const host = _resolvePlotlyTarget(target);",
      "  if (host?.querySelectorAll) {",
      "    for (const node of [...host.querySelectorAll('.js-plotly-plot')]) node.remove?.();",
      "  }",
      "}",
      "const _plotlyOverrides = {",
      "  newPlot: (target) => _mountPlotly(target),",
      "  react: (target) => _mountPlotly(target),",
      "  restyle: (target) => Promise.resolve(_resolvePlotlyTarget(target) ?? target),",
      "  relayout: (target) => Promise.resolve(_resolvePlotlyTarget(target) ?? target),",
      "  update: (target) => Promise.resolve(_resolvePlotlyTarget(target) ?? target),",
      "  purge: (target) => _purgePlotly(target),",
      "  Plots: { resize: (target) => Promise.resolve(_resolvePlotlyTarget(target) ?? target) },",
      "};",
      "const p = new Proxy(baseProxy, { get(t, prop) { return Object.prototype.hasOwnProperty.call(_plotlyOverrides, prop) ? _plotlyOverrides[prop] : t[prop]; } });",
    );
  } else {
    lines.push("const p = baseProxy;");
  }
  if (specifier === "@nteract/view") {
    return [
      "let _ctx = null;",
      "const _cache = new WeakMap();",
      "const _isFile = (v) => Boolean(v && typeof v === 'object' && typeof v.mimeType === 'string' && typeof v.csv === 'function' && typeof v.parquet === 'function');",
      "const _rows = (t) => Object.assign(t.toArray(), { columns: t.schema.fields.map((f) => f.name) });",
      "function _ctxOrThrow() { if (!_ctx) throw new Error('Use @nteract/view hooks inside createRender().'); return _ctx; }",
      "export function useModel() { return _ctxOrThrow().model; }",
      "export function useHost() { return _ctxOrThrow().host; }",
      "export function useModelState(key) {",
      "  const model = useModel();",
      "  const noop = () => {};",
      "  model.on('change:' + key, noop);",
      "  _ctx.cleanups.push(() => model.off('change:' + key, noop));",
      "  return [model.get(key), (next) => { const v = typeof next === 'function' ? next(model.get(key)) : next; model.set(key, v); model.save_changes(); }];",
      "}",
      "export function useLocalState(key) {",
      "  const model = useModel();",
      "  const noop = () => {};",
      "  model.on('change:' + key, noop);",
      "  _ctx.cleanups.push(() => model.off('change:' + key, noop));",
      "  return [model.get(key), (next) => { const v = typeof next === 'function' ? next(model.get(key)) : next; if (model.setLocal) model.setLocal(key, v); else model.set(key, v); }];",
      "}",
      "export function useChannel(alias) { return useModelState(alias); }",
      "export function useData(key, format = 'auto') {",
      "  if (typeof key !== 'string' || !key.trim()) {",
      ${JSON.stringify("    throw new Error('useData(alias) requires a binding name string from set_view data, e.g. useData(\"sales\").');")},
      "  }",
      "  const model = useModel();",
      "  const noop = () => {};",
      "  model.on('change:' + key, noop);",
      "  _ctx.cleanups.push(() => model.off('change:' + key, noop));",
      "  const raw = model.get(key);",
      "  if (raw === undefined) {",
      "    const msg = 'useData(' + JSON.stringify(key) + ') found no binding on model. Pass --data ' + key + '=<path> when running check-view.mjs (or seed it in --state).';",
      "    if (Array.isArray(globalThis.__pagesCheckWarnings) && !globalThis.__pagesCheckWarnings.includes(msg)) globalThis.__pagesCheckWarnings.push(msg);",
      "    return undefined;",
      "  }",
      "  if (!_isFile(raw) || format === 'file') return raw;",
      "  let byFmt = _cache.get(raw); if (!byFmt) { byFmt = new Map(); _cache.set(raw, byFmt); }",
      "  const hit = byFmt.get(format);",
      "  if (hit) { if (hit.ok) return hit.value; if (hit.err) throw hit.error; throw hit.promise; }",
      "  const start = () => {",
      "    if (format === 'table' || format === 'parquet') return raw.parquet();",
      "    if (format === 'csv') return raw.csv();",
      "    if (format === 'json') return raw.json();",
      "    if (format === 'text') return raw.text();",
      "    if (format === 'bytes') return raw.arrayBuffer().then((b) => new Uint8Array(b));",
      "    if (format === 'rows') return raw.mimeType === 'application/vnd.apache.parquet' ? raw.parquet().then(_rows) : raw.csv();",
      "    if (raw.mimeType === 'application/vnd.apache.parquet') return raw.parquet().then(_rows);",
      "    if (raw.mimeType === 'text/csv') return raw.csv();",
      "    if (raw.mimeType === 'application/json') return raw.json();",
      "    if (raw.mimeType.startsWith('text/')) return raw.text();",
      "    return null;",
      "  };",
      "  const p = start();",
      "  if (p === null) return raw;",
      "  const entry = { ok: false, err: false, promise: p.then((value) => { entry.ok = true; entry.value = value; }, (error) => { entry.err = true; entry.error = error; }) };",
      "  byFmt.set(format, entry);",
      "  throw entry.promise;",
      "}",
      "export function createRender(Component) {",
      "  async function render(ctx) {",
      "    if (!ctx) return { render };",
      "    const { model, el, signal, host } = ctx;",
      "    if (signal?.aborted) return () => {};",
      "    const cleanups = [];",
      "    for (let i = 0; i < 8; i++) {",
      "      const prev = _ctx;",
      "      const prevInRender = globalThis.__pagesInCreateRender;",
      "      _ctx = { model, host, signal, cleanups };",
      "      globalThis.__pagesInCreateRender = true;",
      "      let suspended = null;",
      "      try {",
      "        Component({ model, host, signal });",
      "        break;",
      "      } catch (thrown) {",
      "        if (thrown && typeof thrown.then === 'function') suspended = thrown;",
      "        else throw thrown;",
      "      } finally {",
      "        globalThis.__pagesInCreateRender = prevInRender;",
      "        _ctx = prev;",
      "      }",
      "      await suspended;",
      "    }",
      "    if (el && !el.childNodes?.length && globalThis.document) {",
      "      const div = globalThis.document.createElement('div');",
      "      div.textContent = 'rendered';",
      "      el.appendChild(div);",
      "    }",
      "    return () => { for (const fn of cleanups.splice(0)) fn(); };",
      "  }",
      "  render[Symbol.for('nteract.view.createRender')] = true;",
      "  return render;",
      "}",
    ].join("\\n");
  }
  if (!specifier.startsWith("@/components/ui/") && specifier !== "lucide-react" && specifier !== "topojson-client" && specifier !== "pele" && !specifier.startsWith("semiotic/") && specifier !== "react") lines.push("export default p;");
  const namedByLib = {
    ...${JSON.stringify(viewComponents)},
    "maplibre-gl": ${JSON.stringify(maplibreExports)},
    "topojson-client": "bbox feature mesh meshArcs merge mergeArcs neighbors quantize transform untransform".split(" "),
    "lucide-react": ${JSON.stringify(lucideExports)}.split(" "),
    react: ["createElement", "Fragment", "use", "useState", "useEffect", "useLayoutEffect", "useMemo", "useRef", "useCallback", "useReducer", "useId", "useImperativeHandle", "useSyncExternalStore", "useDeferredValue", "createContext", "useContext", "StrictMode", "Suspense", "Component", "createRef", "cloneElement", "isValidElement", "Children", "memo", "forwardRef"],
    "react-dom": ["createPortal", "flushSync"],
    "react-dom/client": ["createRoot", "hydrateRoot"],
    "react/jsx-runtime": ["jsx", "jsxs", "Fragment"],
    "@observablehq/plot": PLOT_EXPORTS,
    d3: D3_EXPORTS,
    pele: "PeleError detectType enableZoom forgetTextWidths mount parse register registered render supports".split(" "),
    katex: "ParseError SETTINGS_SCHEMA __defineFunction __defineMacro __defineSymbol __domTree __parse __renderToDomTree __renderToHTMLTree __setFontMetrics render renderToString version".split(" "),
    "semiotic/network": "ChordDiagram CirclePack DEFAULT_HIT_RADIUS ForceDirectedGraph MultiLineTooltip NetworkCustomChart NetworkPerspectiveBillboard NetworkPerspectiveGround OrbitDiagram ProcessSankey SankeyDiagram StreamNetworkFrame Tooltip TooltipRoot TreeDiagram Treemap composeStyleRules createNetworkPerspectiveFrame dataStateLegend diagnoseProcessSankeyLayout diagnoseProcessSankeyProps explainProcessSankeyLayout formatProcessSankeyIssue glyphExtent glyphPlacement hasOwnTooltipChrome hasTooltipContent hatchFillId hatchPatternDef inventoryAtTime isHatchFill makeNodeRuleContext makeRuleValueResolver markTooltipChrome matchesThreshold networkEdgeHitTarget networkHitTarget preloadFillPatterns preloadNetworkPerspectiveExtras projectNetworkScene registerBuiltInNetworkLayouts resolveNetworkPerspective resolveResponsiveRules resolveStyleRules resolveSvgFill responsiveRuleMatches ruleMatches toProcessSankeyTime useCustomLayoutSelection useForceLayout useNetworkPerspective useSelectionActions validateProcessSankey".split(" "),
    "semiotic/xy": "ANOMALY_FIELD AreaChart BubbleChart BumpChart CandlestickChart ConnectedScatterplot DEFAULT_HIT_RADIUS DifferenceChart FORECAST_SEGMENT_FIELD Heatmap LineChart MinimapChart MultiAxisLineChart MultiLineTooltip MultiPointTooltip QuadrantChart RESOLVED_X_FIELD RESOLVED_Y_FIELD Scatterplot ScatterplotMatrix StackedAreaChart StreamXYFrame Tooltip TooltipRoot WaterfallChart XYCustomChart composeStyleRules dataStateLegend forecastExtents glyphExtent glyphPlacement hasOwnTooltipChrome hasTooltipContent hatchFillId hatchPatternDef hitTargetPoint hitTargetRect isHatchFill makeRuleValueResolver makeXYRuleContext markTooltipChrome matchesThreshold preloadFillPatterns rankBumpData registerBuiltInXYPlugins resolveResponsiveRules resolveStyleRules resolveSvgFill responsiveRuleMatches ruleMatches useCrosshairPosition useCustomLayoutSelection useLinkedCrosshair".split(" "),
    "semiotic/ordinal": "AnnotationLabel BarChart BoxPlot DEFAULT_HIT_RADIUS DonutChart DotPlot FunnelChart GaugeChart GroupedBarChart Histogram LikertChart MultiLineTooltip OrdinalCustomChart PieChart RadarChart RidgelinePlot StackedBarChart StreamOrdinalFrame SwarmPlot SwimlaneChart Tooltip TooltipRoot ViolinPlot composeStyleRules createHatchPattern dataStateLegend estimateLabelWidth glyphExtent glyphPlacement hasOwnTooltipChrome hasTooltipContent hatchFillId hatchPatternDef hitTargetPoint hitTargetRect isHatchFill makeNodeRuleContext makeRuleValueResolver makeStyleRuleStyleFn makeXYRuleContext markTooltipChrome matchesThreshold preloadFillPatterns resolveResponsiveRules resolveStyleRules resolveSvgFill responsiveRuleMatches ruleMatches useCustomLayoutSelection".split(" "),
    "@nteract/sift/parquet": ["loadTableFile", "readParquetMetadata"],
  };
  const renderChildren = "({ children } = {}) => children ?? null";
  if (specifier === "react") {
    lines.push(
      "function _guardHook(name, impl) { return (...args) => { if (!globalThis.__pagesInCreateRender) throw new TypeError('Cannot read properties of null (reading ' + JSON.stringify(name) + ')'); return impl(...args); }; }",
      "const _reactExports = {",
      "  createElement: (type, props, ...children) => ({ $$typeof: Symbol.for('react.transitional.element'), type, props: { ...(props || {}), ...(children.length === 1 ? { children: children[0] } : children.length > 1 ? { children } : {}) } }),",
      "  createContext: (value) => ({ _currentValue: value, Provider: ({ children } = {}) => children ?? null }),",
      "  use: _guardHook('use', (v) => v),",
      "  useState: _guardHook('useState', (init) => [typeof init === 'function' ? init() : init, () => {}]),",
      "  useReducer: _guardHook('useReducer', (_r, init, initFn) => [initFn ? initFn(init) : init, () => {}]),",
      "  useMemo: _guardHook('useMemo', (fn) => fn()),",
      "  useCallback: _guardHook('useCallback', (fn) => fn),",
      "  useRef: _guardHook('useRef', (init) => ({ current: init })),",
      "  useEffect: _guardHook('useEffect', () => {}),",
      "  useLayoutEffect: _guardHook('useLayoutEffect', () => {}),",
      "  useId: _guardHook('useId', () => 'pages-id'),",
      "  useContext: _guardHook('useContext', (ctx) => ctx?._currentValue),",
      "  useDeferredValue: _guardHook('useDeferredValue', (v) => v),",
      "  useImperativeHandle: _guardHook('useImperativeHandle', () => {}),",
      "  useSyncExternalStore: _guardHook('useSyncExternalStore', (_sub, getSnap) => getSnap()),",
      "};",
      "export default new Proxy(p, { get(t, prop) { return Object.prototype.hasOwnProperty.call(_reactExports, prop) ? _reactExports[prop] : t[prop]; } });",
    );
  }
  for (const name of namedByLib[specifier] || []) {
    let value = "p." + name;
    if (specifier.startsWith("@/components/ui/")) {
      value = /^[A-Z]/.test(name) ? renderChildren : "() => ''";
    } else if (specifier === "lucide-react" && /^[A-Z]/.test(name)) {
      value = name === "LucideProvider" ? renderChildren : "() => null";
    } else if (specifier === "react/jsx-runtime" && (name === "jsx" || name === "jsxs")) {
      value = "(type, props) => ({ $$typeof: Symbol.for('react.transitional.element'), type, props: props || {} })";
    } else if (specifier === "react") {
      value = "Object.prototype.hasOwnProperty.call(_reactExports, " + JSON.stringify(name) + ") ? _reactExports[" + JSON.stringify(name) + "] : p." + name;
    }
    lines.push("export const " + name + " = " + value + ";");
  }
  return lines.join("\\n");
}

export async function resolve(specifier, context, nextResolve) {
  const fromUser = !context.parentURL || cfg.userUrls.includes(context.parentURL);
  if (!fromUser) return nextResolve(specifier, context);
  if (cfg.userUrls.includes(specifier)) return nextResolve(specifier, context);
  if (Object.prototype.hasOwnProperty.call(cfg.imports, specifier)) {
    return { url: cfg.imports[specifier], shortCircuit: true };
  }
  if (specifier.startsWith("data/")) {
    const alias = specifier.slice(5);
    if (cfg.files.includes(alias)) {
      return { url: "pages-data:" + encodeURIComponent(alias), shortCircuit: true };
    }
    throw new Error(
      "Unbound data import " + JSON.stringify(specifier) + "; bind it with --data " + alias + "=<path>.",
    );
  }
  if (cfg.libraries.includes(specifier)) {
    // Node has no map canvas, the installed maplibre UMD lacks ESM exports, and React hooks must
    // match the stubbed @nteract/view createRender context rather than resolving a local node_modules React.
    if (specifier === "maplibre-gl" || specifier === "react" || specifier === "react/jsx-runtime") {
      return { url: "pages-lib:" + encodeURIComponent(specifier), shortCircuit: true };
    }
    try {
      return await nextResolve(specifier, context);
    } catch {
      return { url: "pages-lib:" + encodeURIComponent(specifier), shortCircuit: true };
    }
  }
  let https = false;
  try {
    https = new URL(specifier).protocol === "https:";
  } catch {}
  if (https) {
    if (cfg.allowNetwork) return nextResolve(specifier, context);
    return { url: "pages-ext:" + encodeURIComponent(specifier), shortCircuit: true };
  }
  throw new Error(
    "Import " + JSON.stringify(specifier) + " cannot load in a Pages view frame. " +
      "Allowed: " + cfg.libraries.join(", ") + ", bound --import names, data/<alias>, or https: URLs.",
  );
}

export async function load(url, context, nextLoad) {
  if (url.startsWith("pages-data:")) {
    const alias = decodeURIComponent(url.slice("pages-data:".length));
    return {
      format: "module",
      shortCircuit: true,
      source: 'export default globalThis[Symbol.for("pages.checkView.data")].get(' + JSON.stringify(alias) + ");",
    };
  }
  if (url.startsWith("pages-lib:") || url.startsWith("pages-ext:")) {
    const spec = decodeURIComponent(url.slice(url.indexOf(":") + 1));
    return { format: "module", shortCircuit: true, source: stubModule(spec) };
  }
  if (cfg.userUrls.includes(url)) {
    const loaded = await nextLoad(url, { ...context, format: "module" });
    const text =
      typeof loaded.source === "string"
        ? loaded.source
        : Buffer.from(loaded.source).toString("utf8");
    try {
      return { ...loaded, format: "module", source: __pagesJsx.transpileJsx(text) };
    } catch {
      return { ...loaded, format: "module" };
    }
  }
  return nextLoad(url, context);
}
`.trim();

export function checkViewScript() {
  const librariesJson = JSON.stringify([...standardImports]);
  const styleVarsJson = JSON.stringify([...OUTPUT_STYLE_VARIABLES]);
  const loaderSourceJson = JSON.stringify(`${JSX_TRANSFORM}\n${LOADER_HOOK_SOURCE}`);
  return `#!/usr/bin/env node
// Standalone Pages view dry-runner (Node 20.6+, zero npm dependencies).
// Exercises import-map rules, fileObject/model/host contracts, mount,
// animation frames, theme switching, and AbortSignal cleanup without a browser.
//
// Usage:
//   node check-view.mjs <entry.js> [options]
//     --data <alias>=<path>    Bind a local file as model.get(alias) and "data/<alias>" (repeatable)
//     --import <name>=<path>   Bind a local JS file as bare import "<name>" (repeatable)
//     --bytes <alias>=<path>   Bind a local file as a DataView, like as: "bytes" (repeatable)
//     --state <json>           Initial model state JSON object
//     --theme <light|dark>     Starting theme (default: light; switches to opposite during check)
//     --frames <n>             Animation frames to step after mount (default: 1)
//     --timeout <ms>           Timeout for mount and cleanup in ms (default: 5000)
//     --allow-network          Allow https: imports and fetch (default: stubbed offline)
//     --json                   Print machine-readable JSON report

import { readFileSync, realpathSync, statSync } from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const STANDARD_LIBRARIES = ${librariesJson};
const OUTPUT_STYLE_VARIABLES = ${styleVarsJson};
const DATA_SYMBOL = Symbol.for("pages.checkView.data");
const WARNINGS_SYMBOL = Symbol.for("pages.checkView.warnings");
const HELP = \`Usage: node check-view.mjs <entry.js> [options]

Options:
  --data <alias>=<path>    Bind a local file as model.get(alias) and "data/<alias>"
  --import <name>=<path>   Bind a local JS file as bare import "<name>"
  --bytes <alias>=<path>   Bind a local file as a DataView, like as: "bytes"
  --state <json>           Initial model state JSON object
  --theme <light|dark>     Initial theme (default: light)
  --frames <n>             requestAnimationFrame steps to tick (default: 1)
  --timeout <ms>           Timeout per lifecycle phase (default: 5000)
  --allow-network          Allow https: imports and fetch instead of stubbing
  --json                   Emit JSON report
  -h, --help               Show this help
\`;

function parseArgs(argv) {
  const opts = {
    entry: null,
    data: new Map(),
    imports: new Map(),
    bytes: new Map(),
    state: {},
    theme: "light",
    frames: 1,
    timeout: 5000,
    allowNetwork: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(HELP);
      process.exit(0);
    } else if (arg === "--allow-network") {
      opts.allowNetwork = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--data" || arg === "--bytes" || arg === "--import") {
      const pair = argv[++i];
      const eq = pair ? pair.indexOf("=") : -1;
      if (!pair || eq <= 0 || eq === pair.length - 1)
        throw new Error(\`\${arg} expects <name>=<path>\`);
      const name = pair.slice(0, eq);
      const target = path.resolve(pair.slice(eq + 1));
      if (arg === "--data") opts.data.set(name, target);
      else if (arg === "--bytes") opts.bytes.set(name, target);
      else opts.imports.set(name, target);
    } else if (arg === "--state") {
      const raw = argv[++i];
      if (!raw) throw new Error("--state expects a JSON object");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("--state must be a JSON object");
      opts.state = parsed;
    } else if (arg === "--theme") {
      const val = argv[++i];
      if (val !== "light" && val !== "dark") throw new Error("--theme must be light or dark");
      opts.theme = val;
    } else if (arg === "--frames") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0 || n > 120)
        throw new Error("--frames must be an integer between 0 and 120");
      opts.frames = n;
    } else if (arg === "--timeout") {
      const ms = Number(argv[++i]);
      if (!Number.isFinite(ms) || ms < 50 || ms > 120000)
        throw new Error("--timeout must be between 50 and 120000 ms");
      opts.timeout = ms;
    } else if (arg.startsWith("-")) {
      throw new Error(\`Unknown option: \${arg}\`);
    } else if (!opts.entry) {
      opts.entry = path.resolve(arg);
    } else {
      throw new Error(\`Unexpected argument: \${arg}\`);
    }
  }
  if (!opts.entry) throw new Error("Missing entry JavaScript file. Pass --help for usage.");
  return opts;
}

// --- Static pre-check (imports + CSP-blocked eval/new Function) ---

function stripCommentsAndStrings(code) {
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && code[i] !== "\\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\\n") out += "\\n";
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "\`") {
      const quote = ch;
      out += quote;
      i++;
      while (i < n && code[i] !== quote) {
        if (code[i] === "\\\\") {
          i += 2;
          continue;
        }
        if (code[i] === "\\n") out += "\\n";
        i++;
      }
      out += quote;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function stripCommentsOnly(code) {
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && code[i] !== "\\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\\n") out += "\\n";
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "\`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < n && code[i] !== quote) {
        if (code[i] === "\\\\") {
          out += code[i] + (code[i + 1] ?? "");
          i += 2;
          continue;
        }
        out += code[i];
        i++;
      }
      if (i < n) out += code[i++];
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function isHttps(specifier) {
  try {
    return new URL(specifier).protocol === "https:";
  } catch {
    return false;
  }
}

function staticCheckModule(label, filePath, allowedSet) {
  const code = readFileSync(filePath, "utf8");
  const errors = [];
  const warnings = [];
  const noComments = stripCommentsOnly(code);
  const noStrings = stripCommentsAndStrings(code);

  // Check static import / re-export specifiers
  const staticRe = /(?:^|[;}\\n])\\s*(?:import|export)\\s+(?:[^"'\\n;]*?\\s+from\\s+)?(["'])([^"'\\n]+)\\1/gm;
  for (const m of noComments.matchAll(staticRe)) {
    const spec = m[2];
    if (!isHttps(spec) && !allowedSet.has(spec)) {
      errors.push(
        \`Unresolved static import \${JSON.stringify(spec)} in \${label}. Allowed: \${[...allowedSet].join(", ")}, or an https: URL.\`,
      );
    }
  }
  // Check dynamic string-literal import()
  const dynRe = /\\bimport\\s*\\(\\s*(["'])([^"'\\n]+)\\1\\s*\\)/g;
  for (const m of noComments.matchAll(dynRe)) {
    const spec = m[2];
    if (!isHttps(spec) && !allowedSet.has(spec)) {
      warnings.push(
        \`Unresolved dynamic import(\${JSON.stringify(spec)}) in \${label} will fail in the Pages frame.\`,
      );
    }
  }
  if (/\\beval\\s*\\(/.test(noStrings) || /\\bnew\\s+Function\\s*\\(/.test(noStrings)) {
    errors.push(\`CSP violation in \${label}: eval() and new Function() throw in the Pages frame.\`);
  }
  return { errors, warnings };
}

// --- Pages FileAttachment / fileObject implementation ---

function inferMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return (
    {
      ".parquet": "application/vnd.apache.parquet",
      ".csv": "text/csv",
      ".json": "application/json",
      ".js": "text/javascript",
      ".mjs": "text/javascript",
      ".css": "text/css",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
      ".wav": "audio/wav",
    }[ext] ?? "application/octet-stream"
  );
}

function clampOffset(value, fallback, size) {
  if (value === undefined) return fallback;
  const offset = Math.trunc(Number(value)) || 0;
  return offset < 0 ? Math.max(size + offset, 0) : Math.min(offset, size);
}

function parseCsvRows(text) {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\\r" || ch === "\\n") {
      if (ch === "\\r" && clean[i + 1] === "\\n") i++;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  if (!rows.length) {
    const empty = [];
    empty.columns = [];
    return Object.freeze(empty);
  }
  const columns = rows[0];
  const coerce = (raw) => {
    if (raw === "") return null;
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (/^-?(?:0|[1-9]\\d*)(?:\\.\\d+)?(?:[eE][+-]?\\d+)?$/.test(raw)) {
      const n = Number(raw);
      if (Number.isFinite(n)) return n;
    }
    const iso = /^(\\d{4})-(\\d{2})-(\\d{2})(?:T(\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.\\d+)?)?(Z|[+-]\\d{2}:?\\d{2})?)?$/.exec(raw);
    if (iso) {
      const y = Number(iso[1]), m = Number(iso[2]), day = Number(iso[3]);
      const normalized = iso[4] !== undefined && !iso[7] ? raw + "Z" : raw;
      const d = new Date(normalized);
      if (
        !Number.isNaN(d.getTime()) &&
        (iso[7] || (d.getUTCFullYear() === y && d.getUTCMonth() + 1 === m && d.getUTCDate() === day))
      ) {
        return d;
      }
    }
    return raw;
  };
  const out = rows.slice(1).map((vals) => {
    const obj = {};
    for (let c = 0; c < columns.length; c++) obj[columns[c]] = coerce(vals[c] ?? "");
    return obj;
  });
  out.columns = columns;
  return out;
}

function createFileObject(alias, filePath, signal) {
  const raw = new Uint8Array(readFileSync(filePath));
  const size = raw.byteLength;
  const mimeType = inferMimeType(filePath);
  const checkLive = () => {
    if (signal.aborted) throw signal.reason ?? new Error("File object aborted.");
  };
  let textPromise;
  let jsonPromise;
  let csvPromise;
  let parquetPromise;
  const decodeText = () => {
    checkLive();
    textPromise ??= Promise.resolve(new TextDecoder().decode(raw));
    return textPromise;
  };
  return Object.freeze({
    name: alias,
    mimeType,
    size,
    byteLength: size,
    async read(offset, length, reqSignal) {
      checkLive();
      if (reqSignal?.aborted) throw reqSignal.reason ?? new Error("Read aborted.");
      const from = clampOffset(offset, 0, size);
      const end = clampOffset(from + Math.max(0, Number(length) || 0), size, size);
      return raw.slice(from, end);
    },
    async arrayBuffer() {
      checkLive();
      return raw.slice().buffer;
    },
    text() {
      checkLive();
      if (mimeType === "application/vnd.apache.parquet")
        return Promise.reject(new Error(\`\${alias} is Parquet (\${mimeType}), not text. Use useData(\${JSON.stringify(alias)}) or await model.get(\${JSON.stringify(alias)}).parquet().\`));
      return decodeText();
    },
    json() {
      checkLive();
      if (mimeType === "application/vnd.apache.parquet")
        return Promise.reject(new Error(\`\${alias} is Parquet (\${mimeType}), not JSON. Use useData(\${JSON.stringify(alias)}) or await model.get(\${JSON.stringify(alias)}).parquet().\`));
      if (mimeType === "text/csv" || mimeType.startsWith("text/csv;"))
        return Promise.reject(new Error(\`\${alias} is CSV (\${mimeType}), not JSON. Use useData(\${JSON.stringify(alias)}) or await model.get(\${JSON.stringify(alias)}).csv().\`));
      jsonPromise ??= decodeText().then((s) => JSON.parse(s));
      return jsonPromise;
    },
    csv(...options) {
      checkLive();
      if (options.length > 1)
        return Promise.reject(new Error("csv() takes one options object; call it with no options or { typed: true }."));
      const [given] = options;
      if (given !== undefined) {
        if (!given || typeof given !== "object" || Array.isArray(given))
          return Promise.reject(new Error("csv() takes an options object; call it with no options or { typed: true }."));
        for (const key of Object.keys(given)) {
          if (key !== "typed")
            return Promise.reject(new Error(\`csv() has no \${key.slice(0, 40)} option; call it with no options or { typed: true }.\`));
        }
        if ("typed" in given && given.typed !== true)
          return Promise.reject(new Error("csv() always types its values, so its typed option must be true."));
      }
      csvPromise ??= decodeText().then(parseCsvRows);
      return csvPromise;
    },
    parquet(...options) {
      checkLive();
      if (options.length)
        return Promise.reject(new Error("parquet() takes no options yet; call it with none."));
      parquetPromise ??= Promise.resolve().then(() => {
        const magic = (off) => new TextDecoder().decode(raw.subarray(off, off + 4));
        if (size < 8 || magic(0) !== "PAR1" || magic(size - 4) !== "PAR1")
          throw new Error(\`\${alias} is not a valid Parquet file (missing PAR1 header/footer).\`);
        // Minimal Arrow-like table stub when Parquet binary is valid offline
        return Object.freeze({
          numRows: 0,
          schema: { fields: [] },
          getChild: () => ({ length: 0, toArray: () => [] }),
          toArray: () => [],
        });
      });
      return parquetPromise;
    },
    slice(start, end) {
      const from = clampOffset(start, 0, size);
      const to = clampOffset(end, size, size);
      const len = Math.max(to - from, 0);
      const bytes = raw.subarray(from, from + len);
      return Object.freeze({
        size: len,
        async arrayBuffer() {
          checkLive();
          return bytes.slice().buffer;
        },
        async text() {
          checkLive();
          return new TextDecoder().decode(bytes);
        },
      });
    },
  });
}

// --- Pages model and host context ---

function createLocalModel(initial, signal) {
  const values = new Map(Object.entries(initial));
  const listeners = new Map();
  let warnedSend = false;
  const model = {
    get: (key) => values.get(key),
    set(key, value) {
      if (Object.is(values.get(key), value) && values.has(key)) return;
      values.set(key, value);
      for (const fn of [...(listeners.get(\`change:\${key}\`) ?? [])]) {
        if (!signal.aborted) fn();
      }
    },
    setLocal(key, value) { model.set(key, value); },
    on(event, fn) {
      if (signal.aborted) return;
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    off(event, fn) {
      for (const key of event == null ? [...listeners.keys()] : [event]) {
        if (fn == null) listeners.delete(key);
        else listeners.get(key)?.delete(fn);
      }
    },
    save_changes() {},
    send() {
      if (warnedSend) return;
      warnedSend = true;
      console.warn("model.send() has no backend in this view, so its messages go nowhere.");
    },
  };
  signal.addEventListener("abort", () => listeners.clear(), { once: true });
  return model;
}

function makeThemeContext(theme) {
  const dark = theme === "dark";
  const defaults = {
    "--background": dark ? "oklch(0.145 0 0)" : "oklch(1 0 0)",
    "--foreground": dark ? "oklch(0.985 0 0)" : "oklch(0.145 0 0)",
    "--card": dark ? "oklch(0.205 0 0)" : "oklch(0.985 0 0)",
    "--card-foreground": dark ? "oklch(0.985 0 0)" : "oklch(0.145 0 0)",
    "--popover": dark ? "oklch(0.205 0 0)" : "oklch(1 0 0)",
    "--popover-foreground": dark ? "oklch(0.985 0 0)" : "oklch(0.145 0 0)",
    "--primary": dark ? "oklch(0.72 0.16 250)" : "oklch(0.52 0.18 250)",
    "--primary-foreground": "oklch(0.985 0 0)",
    "--secondary": dark ? "oklch(0.269 0 0)" : "oklch(0.96 0 0)",
    "--secondary-foreground": dark ? "oklch(0.985 0 0)" : "oklch(0.205 0 0)",
    "--muted": dark ? "oklch(0.269 0 0)" : "oklch(0.955 0 0)",
    "--muted-foreground": dark ? "oklch(0.708 0 0)" : "oklch(0.556 0 0)",
    "--accent": dark ? "oklch(0.269 0 0)" : "oklch(0.96 0 0)",
    "--accent-foreground": dark ? "oklch(0.985 0 0)" : "oklch(0.205 0 0)",
    "--destructive": "oklch(0.577 0.245 27.325)",
    "--destructive-foreground": "oklch(0.985 0 0)",
    "--border": dark ? "oklch(0.32 0 0)" : "oklch(0.89 0 0)",
    "--input": dark ? "oklch(0.32 0 0)" : "oklch(0.89 0 0)",
    "--ring": dark ? "oklch(0.6 0.15 250)" : "oklch(0.52 0.18 250)",
    "--radius": "0.5rem",
    "--output-ui-font": "system-ui, -apple-system, sans-serif",
    "--output-mono-font": "ui-monospace, SFMono-Regular, monospace",
    "--output-document-font": "Georgia, serif",
  };
  const variables = Object.fromEntries(
    OUTPUT_STYLE_VARIABLES.map((name) => [name, defaults[name] ?? "oklch(0.5 0 0)"]),
  );
  return Object.freeze({
    theme,
    styles: Object.freeze({ variables: Object.freeze(variables) }),
  });
}

// --- Lightweight DOM + Canvas2D + CSS selector shim (zero dependencies) ---

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

function camelToDataAttr(prop) {
  return "data-" + prop.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
}

function makeStyleBag() {
  const props = new Map();
  return new Proxy(
    {
      setProperty(k, v) { props.set(String(k), String(v)); },
      removeProperty(k) { const prev = props.get(String(k)) ?? ""; props.delete(String(k)); return prev; },
      getPropertyValue(k) { return props.get(String(k)) ?? ""; },
      get cssText() { return [...props.entries()].map(([k, v]) => \`\${k}: \${v};\`).join(" "); },
      set cssText(val) {
        props.clear();
        for (const part of String(val).split(";")) {
          const idx = part.indexOf(":");
          if (idx > 0) props.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
        }
      },
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        return props.get(String(prop)) ?? "";
      },
      set(target, prop, value) {
        if (prop in target) target[prop] = value;
        else props.set(String(prop), String(value));
        return true;
      },
    },
  );
}

function makeCanvas2D(canvas) {
  return {
    canvas,
    fillStyle: "#000000",
    strokeStyle: "#000000",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    font: "12px sans-serif",
    textAlign: "start",
    textBaseline: "alphabetic",
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    imageSmoothingEnabled: true,
    shadowBlur: 0,
    shadowColor: "rgba(0,0,0,0)",
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    createImageData(w, h) {
      if (typeof w === "object" && w) { h = w.height; w = w.width; }
      return new globalThis.ImageData(Math.max(1, Math.trunc(w)), Math.max(1, Math.trunc(h)));
    },
    getImageData(x, y, w, h) {
      return new globalThis.ImageData(Math.max(1, Math.trunc(w)), Math.max(1, Math.trunc(h)));
    },
    putImageData() {},
    clearRect() {},
    fillRect() {},
    strokeRect() {},
    drawImage() {},
    save() {},
    restore() {},
    scale() {},
    rotate() {},
    translate() {},
    transform() {},
    setTransform() {},
    resetTransform() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    bezierCurveTo() {},
    quadraticCurveTo() {},
    arc() {},
    arcTo() {},
    ellipse() {},
    rect() {},
    roundRect() {},
    fill() {},
    stroke() {},
    clip() {},
    fillText() {},
    strokeText() {},
    measureText(str) { return { width: String(str ?? "").length * 7 }; },
    setLineDash() {},
    getLineDash() { return []; },
    createLinearGradient() { return { addColorStop() {} }; },
    createRadialGradient() { return { addColorStop() {} }; },
    createPattern() { return {}; },
  };
}

function matchesSimple(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  let rest = sel.trim();
  if (!rest || rest === "*") return true;
  const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length) {
    if (rest[0] === "#") {
      const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m || el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === ".") {
      const m = rest.match(/^\\.([a-zA-Z0-9_-]+)/);
      if (!m || !el.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === "[") {
      const m = rest.match(/^\\[\\s*([a-zA-Z0-9_:-]+)(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\]\\s]+)))?\\s*\\]/);
      if (!m) return false;
      const attrVal = el.getAttribute(m[1]);
      const expected = m[2] ?? m[3] ?? m[4];
      if (attrVal === null) return false;
      if (expected !== undefined && attrVal !== expected) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === ":") {
      // Ignore pseudo-classes like :first-child / :checked for static lookup
      const m = rest.match(/^:[a-zA-Z0-9_-]+(?:\\([^)]*\\))?/);
      if (!m) return false;
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function matchesSelector(el, selector) {
  for (const branch of String(selector).split(",")) {
    const tokens = branch.trim().split(/\\s*(>)\\s*|\\s+/).filter(Boolean);
    if (!tokens.length) continue;
    let idx = tokens.length - 1;
    if (!matchesSimple(el, tokens[idx])) continue;
    idx--;
    let cur = el.parentNode;
    let ok = true;
    while (idx >= 0) {
      if (tokens[idx] === ">") {
        idx--;
        if (!cur || !matchesSimple(cur, tokens[idx])) { ok = false; break; }
        cur = cur.parentNode;
        idx--;
      } else {
        while (cur && !matchesSimple(cur, tokens[idx])) cur = cur.parentNode;
        if (!cur) { ok = false; break; }
        cur = cur.parentNode;
        idx--;
      }
    }
    if (ok) return true;
  }
  return false;
}

class ShimNode {
  constructor(nodeType, ownerDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this._listeners = new Map();
  }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument || cur === this.ownerDocument?.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  appendChild(child) {
    if (!child) return child;
    if (child.nodeType === 11) {
      for (const n of [...child.childNodes]) this.appendChild(n);
      return child;
    }
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(node, ref) {
    if (!ref) return this.appendChild(node);
    const idx = this.childNodes.indexOf(ref);
    if (idx === -1) return this.appendChild(node);
    if (node.parentNode) node.remove();
    node.parentNode = this;
    this.childNodes.splice(idx, 0, node);
    return node;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) { this.childNodes.splice(idx, 1); child.parentNode = null; }
    return child;
  }
  append(...nodes) {
    for (const n of nodes) {
      this.appendChild(typeof n === "string" ? this.ownerDocument.createTextNode(n) : n);
    }
  }
  prepend(...nodes) {
    const first = this.firstChild;
    for (const n of nodes) {
      this.insertBefore(typeof n === "string" ? this.ownerDocument.createTextNode(n) : n, first);
    }
  }
  replaceChildren(...nodes) {
    for (const c of [...this.childNodes]) c.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  addEventListener(type, fn, opts) {
    if (typeof fn !== "function") return;
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
    const sig = typeof opts === "object" ? opts?.signal : null;
    if (sig) sig.addEventListener("abort", () => this.removeEventListener(type, fn), { once: true });
  }
  removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); }
  dispatchEvent(ev) {
    for (const fn of [...(this._listeners.get(ev.type) ?? [])]) fn.call(this, ev);
    return true;
  }
}

class ShimText extends ShimNode {
  constructor(text, ownerDocument) {
    super(3, ownerDocument);
    this.data = String(text ?? "");
  }
  get textContent() { return this.data; }
  set textContent(v) { this.data = String(v ?? ""); }
}

class ShimElement extends ShimNode {
  constructor(tag, ownerDocument) {
    super(1, ownerDocument);
    this.tagName = String(tag).toUpperCase();
    this.nodeName = this.tagName;
    this._attrs = new Map();
    this._classes = new Set();
    this._ctx2d = null;
    this.style = makeStyleBag();
    this._value = "";
    this._valueSet = false;
    this._selectedIndex = null;
    this.checked = false;
    this.disabled = false;
    this.width = this.tagName === "CANVAS" ? 300 : 0;
    this.height = this.tagName === "CANVAS" ? 150 : 0;
    this.tabIndex = -1;
    this.classList = {
      add: (...cs) => { for (const c of cs) if (c) this._classes.add(c); this._syncClass(); },
      remove: (...cs) => { for (const c of cs) this._classes.delete(c); this._syncClass(); },
      contains: (c) => this._classes.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !this._classes.has(c) : Boolean(force);
        if (on) this._classes.add(c); else this._classes.delete(c);
        this._syncClass();
        return on;
      },
    };
    this.dataset = new Proxy({}, {
      get: (_, prop) => {
        if (typeof prop !== "string") return undefined;
        const v = this._attrs.get(camelToDataAttr(prop));
        return v === undefined ? undefined : v;
      },
      set: (_, prop, value) => {
        if (typeof prop === "string") this._attrs.set(camelToDataAttr(prop), String(value));
        return true;
      },
      deleteProperty: (_, prop) => {
        if (typeof prop === "string") this._attrs.delete(camelToDataAttr(prop));
        return true;
      },
    });
  }
  _syncClass() {
    const val = [...this._classes].join(" ");
    if (val) this._attrs.set("class", val); else this._attrs.delete("class");
  }
  get id() { return this._attrs.get("id") ?? ""; }
  set id(v) { this._attrs.set("id", String(v)); }
  get selectedIndex() {
    if (this.tagName !== "SELECT") return -1;
    if (this._selectedIndex === -1) return -1;
    const options = this.querySelectorAll("option");
    if (!options.length) return -1;
    const idx = options.findIndex(
      (opt) => opt.selected === true || (opt.selected === undefined && opt.hasAttribute("selected")),
    );
    return idx >= 0 ? idx : 0;
  }
  get value() {
    if (this.tagName === "SELECT") {
      if (this._selectedIndex === -1) return "";
      const options = this.querySelectorAll("option");
      const chosen =
        options.find(
          (opt) =>
            opt.selected === true || (opt.selected === undefined && opt.hasAttribute("selected")),
        ) ?? options[0];
      return chosen ? chosen.value : "";
    }
    if (this.tagName === "OPTION" && !this._valueSet) return this.textContent;
    return this._value;
  }
  set value(v) {
    const str = String(v ?? "");
    if (this.tagName === "SELECT") {
      const options = this.querySelectorAll("option");
      const idx = options.findIndex((opt) => opt.value === str);
      for (let i = 0; i < options.length; i++) options[i].selected = i === idx;
      this._selectedIndex = idx;
      return;
    }
    this._value = str;
    this._valueSet = true;
  }
  get className() { return [...this._classes].join(" "); }
  set className(v) {
    this._classes = new Set(String(v ?? "").split(/\\s+/).filter(Boolean));
    this._syncClass();
  }
  setAttribute(name, value) {
    const k = String(name).toLowerCase();
    const v = String(value);
    this._attrs.set(k, v);
    if (k === "class") this._classes = new Set(v.split(/\\s+/).filter(Boolean));
    else if (k === "value" && this.tagName !== "SELECT") this.value = v;
    else if (k === "width") this.width = Number(v) || 0;
    else if (k === "height") this.height = Number(v) || 0;
    else if (k === "style") this.style.cssText = v;
  }
  getAttribute(name) {
    const v = this._attrs.get(String(name).toLowerCase());
    return v === undefined ? null : v;
  }
  hasAttribute(name) { return this._attrs.has(String(name).toLowerCase()); }
  removeAttribute(name) {
    const k = String(name).toLowerCase();
    this._attrs.delete(k);
    if (k === "class") this._classes.clear();
  }
  get textContent() {
    return this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(v) {
    this.replaceChildren(v == null || v === "" ? [] : this.ownerDocument.createTextNode(String(v)));
    if (v == null || v === "") this.childNodes = [];
  }
  get innerHTML() { return this.textContent; }
  set innerHTML(html) {
    for (const c of [...this.childNodes]) c.parentNode = null;
    this.childNodes = [];
    parseHtmlInto(String(html ?? ""), this, this.ownerDocument);
  }
  getContext(type) {
    if (type === "2d") {
      this._ctx2d ??= makeCanvas2D(this);
      return this._ctx2d;
    }
    return null;
  }
  getBoundingClientRect() {
    const w = this.width || 540;
    const h = this.height || 350;
    return { x: 0, y: 0, left: 0, top: 0, right: w, bottom: h, width: w, height: h };
  }
  get clientWidth() { return this.width || 540; }
  get clientHeight() { return this.height || 350; }
  focus() {}
  blur() {}
  click() { this.dispatchEvent({ type: "click", target: this, preventDefault() {}, stopPropagation() {} }); }
  setPointerCapture() {}
  releasePointerCapture() {}
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (matchesSelector(child, selector)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  getElementById(id) { return this.querySelector(\`#\${id}\`); }
  matches(selector) { return matchesSelector(this, selector); }
  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
}

function parseHtmlInto(html, root, doc) {
  const stack = [root];
  let i = 0;
  const n = html.length;
  while (i < n) {
    const cur = stack[stack.length - 1];
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      if (i < n) cur.appendChild(doc.createTextNode(html.slice(i)));
      break;
    }
    if (lt > i) cur.appendChild(doc.createTextNode(html.slice(i, lt)));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (html[lt + 1] === "/") {
      const gt = html.indexOf(">", lt + 2);
      if (gt === -1) break;
      const closeTag = html.slice(lt + 2, gt).trim().toUpperCase();
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].tagName === closeTag) { stack.length = s; break; }
      }
      i = gt + 1;
      continue;
    }
    const tagMatch = html.slice(lt + 1).match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
    if (!tagMatch) {
      cur.appendChild(doc.createTextNode("<"));
      i = lt + 1;
      continue;
    }
    const tagName = tagMatch[1].toLowerCase();
    let p = lt + 1 + tagMatch[1].length;
    const el = doc.createElement(tagName);
    let selfClosing = false;
    while (p < n) {
      while (p < n && /\\s/.test(html[p])) p++;
      if (p >= n) break;
      if (html[p] === ">") { p++; break; }
      if (html[p] === "/" && html[p + 1] === ">") { selfClosing = true; p += 2; break; }
      const attrMatch = html.slice(p).match(/^([a-zA-Z0-9_:@.-]+)/);
      if (!attrMatch) { p++; continue; }
      const attrName = attrMatch[1];
      p += attrName.length;
      while (p < n && /\\s/.test(html[p])) p++;
      let attrVal = "";
      if (html[p] === "=") {
        p++;
        while (p < n && /\\s/.test(html[p])) p++;
        if (html[p] === '"' || html[p] === "'") {
          const q = html[p++];
          const endQ = html.indexOf(q, p);
          attrVal = endQ === -1 ? html.slice(p) : html.slice(p, endQ);
          p = endQ === -1 ? n : endQ + 1;
        } else {
          const valMatch = html.slice(p).match(/^[^\\s>]+/);
          attrVal = valMatch ? valMatch[0] : "";
          p += attrVal.length;
        }
      }
      el.setAttribute(attrName, attrVal);
    }
    cur.appendChild(el);
    if (tagName === "style" || tagName === "script") {
      const closeRe = new RegExp(\`</\${tagName}\\\\s*>\`, "i");
      const m = closeRe.exec(html.slice(p));
      if (m) {
        el.appendChild(doc.createTextNode(html.slice(p, p + m.index)));
        p += m.index + m[0].length;
      } else {
        el.appendChild(doc.createTextNode(html.slice(p)));
        p = n;
      }
    } else if (!selfClosing && !VOID_TAGS.has(tagName)) {
      stack.push(el);
    }
    i = p;
  }
}

function installBrowserGlobals(context, allowNetwork) {
  const doc = {
    nodeType: 9,
    createElement(tag) { return new ShimElement(tag, doc); },
    createElementNS(_, tag) { return new ShimElement(tag, doc); },
    createTextNode(t) { return new ShimText(t, doc); },
    createDocumentFragment() { return new ShimNode(11, doc); },
    querySelector(s) { return doc.body.querySelector(s); },
    querySelectorAll(s) { return doc.body.querySelectorAll(s); },
    getElementById(id) { return doc.body.getElementById(id); },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = doc.createElement("html");
  doc.head = doc.createElement("head");
  doc.body = doc.createElement("body");
  doc.documentElement.append(doc.head, doc.body);

  let rafSeq = 0;
  const rafQueue = new Map();
  const activeIntervals = new Set();
  let syntheticNow = performance.now();

  const winListeners = new Map();
  const win = {
    document: doc,
    HTMLIFrameElement: class HTMLIFrameElement extends ShimElement {},
    devicePixelRatio: 1,
    innerWidth: 720,
    innerHeight: 600,
    location: { href: "about:srcdoc", origin: "null", protocol: "about:" },
    getComputedStyle(el) {
      return {
        getPropertyValue(name) {
          return el?.style?.getPropertyValue?.(name) || context.styles.variables[name] || "";
        },
      };
    },
    addEventListener(type, fn, opts) {
      if (typeof fn !== "function") return;
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
      const sig = typeof opts === "object" ? opts?.signal : null;
      if (sig) sig.addEventListener("abort", () => win.removeEventListener(type, fn), { once: true });
    },
    removeEventListener(type, fn) { winListeners.get(type)?.delete(fn); },
    requestAnimationFrame(cb) {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) { rafQueue.delete(id); },
  };
  doc.defaultView = win;

  globalThis.window = win;
  globalThis.self = win;
  globalThis.document = doc;
  globalThis.HTMLElement = ShimElement;
  globalThis.Element = ShimElement;
  globalThis.Node = ShimNode;
  globalThis.requestAnimationFrame = win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = win.cancelAnimationFrame;
  globalThis.getComputedStyle = win.getComputedStyle;
  globalThis.ImageData = class ImageData {
    constructor(dataOrWidth, widthOrHeight, maybeHeight) {
      if (dataOrWidth instanceof Uint8ClampedArray) {
        this.data = dataOrWidth;
        this.width = widthOrHeight;
        this.height = maybeHeight ?? Math.floor(dataOrWidth.length / (4 * widthOrHeight));
      } else {
        this.width = dataOrWidth;
        this.height = widthOrHeight;
        this.data = new Uint8ClampedArray(this.width * this.height * 4);
      }
    }
  };
  globalThis.Image = class Image {
    constructor() { this.width = 0; this.height = 0; this._src = ""; }
    set src(v) { this._src = String(v); }
    get src() { return this._src; }
  };
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  globalThis.MutationObserver = class MutationObserver {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setInterval = (fn, ms, ...args) => {
    const h = origSetInterval(fn, ms, ...args);
    h.unref?.();
    activeIntervals.add(h);
    return h;
  };
  globalThis.clearInterval = (h) => { activeIntervals.delete(h); origClearInterval(h); };
  globalThis.setTimeout = (fn, ms, ...args) => {
    const h = origSetTimeout(fn, ms, ...args);
    h.unref?.();
    return h;
  };

  // Enforce Pages frame CSP on fetch()
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input?.url ?? String(input);
    if (/^(?:data|blob):/i.test(rawUrl))
      throw new TypeError(\`Pages CSP blocks fetch() of \${rawUrl.slice(0, 16)} URLs.\`);
    if (!allowNetwork)
      throw new Error(\`Network fetch(\${JSON.stringify(rawUrl)}) blocked in offline dry-run (pass --allow-network to allow).\`);
    return realFetch(input, init);
  };

  return {
    doc,
    win,
    stepFrame() {
      syntheticNow = Math.max(syntheticNow, performance.now()) + 16.67;
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb(syntheticNow);
      return pending.length;
    },
    counts() {
      return {
        pendingRafs: rafQueue.size,
        activeIntervals: activeIntervals.size,
        windowListeners: [...winListeners.values()].reduce((n, s) => n + s.size, 0),
      };
    },
  };
}

// --- Node module loader hook mirroring Pages import-map resolution ---

const LOADER_SOURCE = ${loaderSourceJson};

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(\`\${label} timed out after \${ms}ms.\`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = {
    ok: false,
    entry: opts.entry,
    framesStepped: 0,
    themeSwitched: false,
    cleanedUp: false,
    warnings: [],
    errors: [],
  };

  // Verify entry, import, and data files exist
  for (const [label, filePath] of [
    ["entry", opts.entry],
    ...[...opts.imports.entries()].map(([k, v]) => [\`import "\${k}"\`, v]),
    ...[...opts.data.entries(), ...opts.bytes.entries()].map(([k, v]) => [\`data "\${k}"\`, v]),
  ]) {
    try {
      if (!statSync(filePath).isFile()) throw new Error("not a file");
    } catch {
      throw new Error(\`Cannot read \${label} at \${filePath}\`);
    }
  }

  // 1. Static import & CSP pre-check
  const allowed = new Set([
    ...STANDARD_LIBRARIES,
    ...opts.imports.keys(),
    ...[...opts.data.keys()].map((a) => \`data/\${a}\`),
  ]);
  for (const [label, filePath] of [["entry", opts.entry], ...opts.imports.entries()]) {
    const res = staticCheckModule(label, filePath, allowed);
    report.errors.push(...res.errors);
    report.warnings.push(...res.warnings);
  }
  if (report.errors.length) {
    emit(report, opts.json);
    process.exit(1);
  }

  // 2. Register Pages import-map loader hook (canonicalize symlinks like /var -> /private/var)
  const entryUrl = pathToFileURL(realpathSync(opts.entry)).href;
  const importUrls = Object.fromEntries(
    [...opts.imports.entries()].map(([k, v]) => [k, pathToFileURL(realpathSync(v)).href]),
  );
  const userUrls = [entryUrl, ...Object.values(importUrls)];
  register("data:text/javascript," + encodeURIComponent(LOADER_SOURCE), {
    data: {
      libraries: STANDARD_LIBRARIES,
      imports: importUrls,
      files: [...opts.data.keys()],
      userUrls,
      allowNetwork: opts.allowNetwork,
    },
  });

  // 3. Install Pages runtime globals, data files, model, and host
  const ac = new AbortController();
  const { signal } = ac;
  let currentContext = makeThemeContext(opts.theme);
  const contextListeners = new Set();
  const host = {
    getContext: () => currentContext,
    onContextChange(listener) {
      if (typeof listener !== "function") return () => {};
      contextListeners.add(listener);
      return () => contextListeners.delete(listener);
    },
    setTooltip(tooltip) {
      if (tooltip == null) return;
      if (typeof tooltip !== "object") {
        throw new TypeError("host.setTooltip expects null or an object");
      }
      if (typeof tooltip.x !== "number" || !Number.isFinite(tooltip.x) || typeof tooltip.y !== "number" || !Number.isFinite(tooltip.y)) {
        throw new TypeError("host.setTooltip requires finite numeric x and y coordinates");
      }
      if (tooltip.rows !== undefined) {
        if (!Array.isArray(tooltip.rows)) {
          throw new TypeError("host.setTooltip rows must be an array of { key, value } strings");
        }
        for (const row of tooltip.rows) {
          if (!row || typeof row !== "object" || typeof row.key !== "string" || typeof row.value !== "string") {
            throw new TypeError("host.setTooltip rows entries require string key and string value");
          }
        }
      }
    },
  };
  const env = installBrowserGlobals(currentContext, opts.allowNetwork);
  const dataRegistry = new Map();
  const initialState = { ...opts.state };
  for (const [alias, filePath] of opts.data.entries()) {
    const fileObj = createFileObject(alias, filePath, signal);
    dataRegistry.set(alias, fileObj);
    initialState[alias] = fileObj;
  }
  for (const [alias, filePath] of opts.bytes.entries()) {
    const bytes = new Uint8Array(readFileSync(filePath));
    initialState[alias] = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  globalThis[DATA_SYMBOL] = dataRegistry;
  globalThis[WARNINGS_SYMBOL] = report.warnings;
  const model = createLocalModel(initialState, signal);
  const el = env.doc.createElement("div");
  env.doc.body.appendChild(el);

  // 4. Import entry and validate export contract
  const BARE_REACT_HINT =
    'React component exported directly. Export default { render: createRender(App) } from "@nteract/view" and read bindings with useData("alias"), not props.';
  const CREATE_RENDER_MARK = Symbol.for("nteract.view.createRender");
  const NULL_HOOK_ERROR = new RegExp(
    ${JSON.stringify(
      "(?:Cannot read properties of null \\(reading ['\"]" +
        "(?:use|useState|useEffect|useLayoutEffect|useInsertionEffect|useMemo|useCallback|useRef|useContext|useReducer|useId|useTransition|useDeferredValue|useSyncExternalStore|useImperativeHandle|useDebugValue|useActionState|useOptimistic|useFormStatus)" +
        "['\"]\\)|null is not an object \\(evaluating '[^']*\\." +
        "(?:use|useState|useEffect|useLayoutEffect|useInsertionEffect|useMemo|useCallback|useRef|useContext|useReducer|useId|useTransition|useDeferredValue|useSyncExternalStore|useImperativeHandle|useDebugValue|useActionState|useOptimistic|useFormStatus)" +
        "'\\)|can't access property [\"']" +
        "(?:use|useState|useEffect|useLayoutEffect|useInsertionEffect|useMemo|useCallback|useRef|useContext|useReducer|useId|useTransition|useDeferredValue|useSyncExternalStore|useImperativeHandle|useDebugValue|useActionState|useOptimistic|useFormStatus)" +
        "[\"'],[^\\n]*is null)",
    )},
  );
  const isReactEl = (v) =>
    typeof v === "object" &&
    v !== null &&
    (v.$$typeof === Symbol.for("react.element") ||
      v.$$typeof === Symbol.for("react.transitional.element"));
  const rethrowReact = (error) => {
    if (error instanceof TypeError && NULL_HOOK_ERROR.test(error.message)) {
      throw new Error(BARE_REACT_HINT, { cause: error });
    }
    throw error;
  };
  const exported = await withTimeout(import(entryUrl), opts.timeout, "Module import");
  let widget;
  if (exported.default !== undefined) {
    if (typeof exported.default === "function") {
      if (exported.default.length >= 1) {
        widget = { render: exported.default };
      } else {
        try {
          widget = await withTimeout(exported.default(), opts.timeout, "Default factory");
        } catch (error) {
          rethrowReact(error);
        }
      }
    } else {
      widget = exported.default;
    }
  } else if (typeof exported.render === "function") {
    widget = { initialize: exported.initialize, render: exported.render };
  }
  if (isReactEl(widget)) {
    throw new Error(BARE_REACT_HINT);
  }
  if (
    !widget ||
    (typeof widget.initialize !== "function" && typeof widget.render !== "function")
  ) {
    throw new Error(
      "Export render({ model, el, signal, host }) or a default AFM object.",
    );
  }

  // 5. Run initialize + render
  const cleanups = [];
  if (typeof widget.initialize === "function") {
    const initCleanup = await withTimeout(
      Promise.resolve(widget.initialize({ model, signal })),
      opts.timeout,
      "initialize()",
    );
    if (typeof initCleanup === "function") cleanups.push(initCleanup);
  }
  globalThis.__pagesCheckWarnings = report.warnings;
  if (typeof widget.render === "function") {
    let renderCleanup;
    try {
      renderCleanup = await withTimeout(
        Promise.resolve(widget.render({ model, el, signal, host })),
        opts.timeout,
        "render()",
      );
    } catch (error) {
      if (!widget.render[CREATE_RENDER_MARK]) rethrowReact(error);
      throw error;
    }
    if (isReactEl(renderCleanup)) {
      throw new Error(BARE_REACT_HINT);
    }
    if (typeof renderCleanup === "function") cleanups.push(renderCleanup);
  }

  // 6. Step animation frames
  for (let f = 0; f < opts.frames; f++) {
    env.stepFrame();
    report.framesStepped++;
  }
  if (el.childNodes.length === 0 && !el.textContent) {
    report.warnings.push("Mount container (el) is empty after render().");
  }

  // 7. Exercise light <-> dark theme switch
  currentContext = makeThemeContext(opts.theme === "light" ? "dark" : "light");
  for (const listener of [...contextListeners]) listener(currentContext);
  report.themeSwitched = true;

  // 8. Abort signal and run cleanups
  ac.abort();
  for (const fn of cleanups) {
    await withTimeout(Promise.resolve(fn()), opts.timeout, "cleanup()");
  }
  report.cleanedUp = true;

  const after = env.counts();
  if (after.pendingRafs > 0)
    report.warnings.push(\`\${after.pendingRafs} requestAnimationFrame callback(s) left pending after abort/cleanup.\`);
  if (after.activeIntervals > 0)
    report.warnings.push(\`\${after.activeIntervals} setInterval timer(s) left active after abort/cleanup.\`);
  if (after.windowListeners > 0)
    report.warnings.push(\`\${after.windowListeners} window event listener(s) left attached after abort/cleanup.\`);

  report.ok = true;
  emit(report, opts.json);
}

function emit(report, asJson) {
  if (asJson) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\\n");
    return;
  }
  if (report.ok) {
    console.log(
      \`OK \${path.basename(report.entry)}: mounted, \${report.framesStepped} frame(s), theme switched, cleaned up.\`,
    );
  } else {
    for (const err of report.errors) console.error(\`ERROR: \${err}\`);
  }
  for (const warn of report.warnings) console.warn(\`WARN: \${warn}\`);
}

main().catch((error) => {
  const asJson = process.argv.includes("--json");
  const msg = error?.stack ?? String(error);
  const warnings = Array.isArray(globalThis.__pagesCheckWarnings)
    ? globalThis.__pagesCheckWarnings
    : [];
  if (asJson) {
    process.stdout.write(JSON.stringify({ ok: false, errors: [msg], warnings }, null, 2) + "\\n");
  } else {
    console.error(\`FAIL: \${msg}\`);
    for (const warn of warnings) console.warn(\`WARN: \${warn}\`);
  }
  process.exit(1);
});
`;
}
