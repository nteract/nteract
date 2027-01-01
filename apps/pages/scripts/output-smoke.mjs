// Browser checks of the real frame boundary and Pages' source adapter.
import { launchSmokeBrowser } from "./smoke-harness.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { build } from "esbuild";
import { browserMermaidPlugin } from "./browser-mermaid.mjs";
import { browserSiftPlugin, siftCsvWasmPath, siftWasmPath } from "./browser-sift.mjs";
import { chromium, firefox, webkit, expect } from "@playwright/test";
import { prepareFrameHtml } from "./build-output.mjs";
import { parquetFixture } from "../test/parquet-fixture.mjs";
import { DATAFRAME_LIMITS } from "../viewer/sift-dataset.ts";
await prepareFrameHtml();
const { default: worker } = await import("../output/worker.ts");
import { OUTPUT_FRAME_URL } from "../shared/output-view.ts";
import { OUTPUT_FRAME_PATH } from "../shared/output-frame-paths.ts";
import { BOOT_FAILURE } from "@nteract/output-frame/lifecycle";
import { buildLibraryCatalog } from "./library-catalog.mjs";
import { mediaGuide } from "../agent-media-guides.ts";
import { libraryCatalogResponse } from "../worker/library-catalog.ts";
import { localFrameCsp } from "./local-frame-csp.mjs";
// The page's origin, once its server listens below.
let pageOrigin;
// The local output host: the output Worker's answers, the bootstrap byte for
// byte, on a loopback origin of its own, as the repository's local frame
// servers serve it. Its CSP admits library modules over https only, so this
// host also admits the page's loopback origin (local-frame-csp.mjs), where
// the page serves its library catalog. Browsers let a loopback frame reach
// another loopback origin; a frame on a public address could not.
const frameServer = process.env.PAGES_OUTPUT_LIVE
  ? null
  : createServer(async (req, res) => {
      const response = await worker.fetch(
        new Request(`http://${req.headers.host}${req.url}`, { method: req.method }),
      );
      const headers = Object.fromEntries(response.headers);
      if (headers["content-security-policy"])
        headers["content-security-policy"] = localFrameCsp(pageOrigin);
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
    });
if (frameServer) await new Promise((resolve) => frameServer.listen(0, "127.0.0.1", resolve));
const configuredFrameUrl = process.env.PAGES_OUTPUT_LIVE
  ? OUTPUT_FRAME_URL
  : `http://localhost:${frameServer.address().port}${OUTPUT_FRAME_PATH}`;
const out = new URL(
  process.env.PAGES_OUTPUT_ARTIFACT
    ? "../test-results/output-real/"
    : "../test-results/output-smoke/",
  import.meta.url,
);
await mkdir(out, { recursive: true });
const pageId = "33333333-3333-4333-8333-333333333333";
const wav = Buffer.alloc(44 + 32000);
wav.write("RIFF");
wav.writeUInt32LE(wav.length - 8, 4);
wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24);
wav.writeUInt32LE(16000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write("data", 36);
wav.writeUInt32LE(wav.length - 44, 40);
for (let i = 0; i < 16000; i++)
  wav.writeInt16LE(Math.sin((i * 2 * Math.PI * 261.63) / 8000) * 8000, 44 + i * 2);
const code = `export default {
 async initialize({model}) { if(document.documentElement.dataset.theme!=='light') throw Error('Initial theme was not applied'); await Promise.resolve(); model.set('initialized', true); },
 async render({model,el,host,signal}) {
  if (!model.get('initialized')) throw Error('render preceded initialize');
  if (!(model.get('recording') instanceof DataView)) throw Error('binary contract');
  let domBlocked = false, storageBlocked = false;
  try { parent.document.body; } catch { domBlocked=true; }
  try { localStorage.length; } catch { storageBlocked=true; }
  if (!domBlocked || !storageBlocked || window.__TAURI__) throw Error('isolation failed');
  await host.getModel('unknown').then(() => {throw Error('unexpected composition');}, () => {});
  const url=URL.createObjectURL(new Blob([model.get('recording')],{type:'audio/wav'}));
  el.innerHTML='<h2>Listen and explore</h2><p>Isolated audio with transferred WAV bytes</p><audio controls style="width:100%"></audio><label>Playhead <input type="range" min="0" max="2" step="0.01" value="0"></label><output>0.00</output>';
  el.dataset.theme=host.getContext().theme; host.onContextChange(context=>{el.dataset.theme=context.theme});
  const audio=el.querySelector('audio'); audio.src=url;
  el.querySelector('input').addEventListener('input',e=>{model.set('time',Number(e.target.value));audio.currentTime=model.get('time')},{signal});
  model.on('change:time',()=>{el.querySelector('output').textContent=model.get('time').toFixed(2)});
  model.on('change:recording',()=>{if(model.get('recording') instanceof DataView)el.dataset.recordingChanges=String(Number(el.dataset.recordingChanges??0)+1)});
  return ()=>{audio.pause();URL.revokeObjectURL(url)};
 }
}`;
const tokens = await readFile(
  new URL("../../../src/styles/notebook-tokens.css", import.meta.url),
  "utf8",
);
const baseStyle = await readFile(
  new URL(import.meta.resolve("@nteract/output-frame/styles.css")),
  "utf8",
);
const plotlyExample = mediaGuide("/llms/libraries.txt", "https://pages.example").match(
  /```js\n(import Plotly [\s\S]*?)\n```/,
);
assert.ok(plotlyExample, "The libraries guide must contain its runnable Plotly example.");
const comparison = [
  ...mediaGuide("/llms/figures.txt", "https://pages.example").matchAll(/```js\n([\s\S]*?)\n```/g),
].find(([, code]) => code.includes("export function Compare"));
assert.ok(comparison, "The figures guide must contain its data-bound comparison.");
const trace = [
  ...mediaGuide("/llms/figures.txt", "https://pages.example").matchAll(/```js\n([\s\S]*?)\n```/g),
].find(([, code]) => code.includes('from "d3"'));
assert.ok(trace, "The figures guide must include its Plot and D3 example.");
const entries = {
  "trace-example": [Buffer.from(trace[1]), "text/javascript"],
  "figure-example": [Buffer.from(comparison[1]), "text/javascript"],
  // Exercise the kit's default selection style independently of the guide's layout.
  "figure-controls": [
    Buffer.from(`import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { Figure, FigureControls } from "@/components/ui/figure";
function Controls() {
  const [value, onValueChange] = useState("Tasks");
  return h(Figure, null, h(FigureControls, {label:"Metric", options:["Tasks","Minutes"], value, onValueChange}));
}
export function render({el}) {
  const root = createRoot(el);
  root.render(h(Controls));
  return () => root.unmount();
}`),
    "text/javascript",
  ],
  runs: [Buffer.from("run,Tasks,Minutes\nBase,50,60\nLatest,63,25\n"), "text/csv"],
  updatedRuns: [
    Buffer.from('[{"run":"Base","Tasks":50,"Minutes":60},{"run":"Next","Tasks":65,"Minutes":22}]'),
    "application/json",
  ],
  counter: [
    await readFile(new URL("../test/fixtures/anywidget-counter/index.mjs", import.meta.url)),
    "text/javascript",
  ],
  counterstyle: [
    await readFile(new URL("../test/fixtures/anywidget-counter/style.css", import.meta.url)),
    "text/css",
  ],
  composed: [
    Buffer.from(`export default {
    async render({model, el, host, signal}) {
      const child = await host.getWidget(model.get('child'));
      const same = await host.getModel(model.get('child'));
      if (same.get('count') !== 42) throw Error('wrong child model');
      const left=document.createElement('div'), right=document.createElement('div');
      el.append(left, right);
      await child.render({el:left, signal});
      await child.render({el:right, signal});
    }
  }`),
    "text/javascript",
  ],
  layout: [
    Buffer.from(`export default { render({el,signal}) {
    el.innerHTML='<svg viewBox="0 0 600 100" style="display:block;width:100%;height:auto" role="img" aria-label="Responsive chart"><path d="M0,100 L600,0" stroke="currentColor"/></svg><p style="margin:32px 0">Normal-flow margins</p><label>Selection<input type="range" min="0" max="10" value="5"></label><button>Toggle height</button><div id="tall" style="height:1600px;float:left;width:100%">Tall output</div><div class="output-scroll" role="region" aria-label="Wide results" tabindex="0" style="clear:both;max-height:100px"><div style="width:1800px;height:300px">Deliberately scrollable content</div></div><p style="margin:24px 0">Last line</p>';
    el.querySelector('button').addEventListener('click',()=>{const t=el.querySelector('#tall');t.style.height=t.style.height==='1600px'?'40px':'1600px'},{signal});
  } }`),
    "text/javascript",
  ],
  code: [Buffer.from(code), "text/javascript"],
  // The same widget as other code: a change to it remounts the frame.
  code2: [Buffer.from(code + "\n// another build"), "text/javascript"],
  recording: [wav, "audio/wav"],
  // A second recording: moving to it is a data change, not a remount.
  recording2: [Buffer.concat([wav.subarray(0, 44), Buffer.alloc(32000)]), "audio/wav"],
  // A module view that keeps a click count in its DOM and asks its files
  // for text, JSON and a Parquet table.
  modview: [
    Buffer.from(`export async function render({ model, el, signal }) {
  let count = 0;
  el.innerHTML = '<button id="count">0</button><p id="label"></p><p id="config"></p><p id="table"></p>';
  const button = el.querySelector('#count');
  button.addEventListener('click', () => { button.textContent = String(++count); }, { signal });
  const label = async () => { el.querySelector('#label').textContent = await model.get('label').text(); };
  const config = async () => { el.querySelector('#config').textContent = (await model.get('config').json()).greeting; };
  const table = async () => {
    const rows = await model.get('table').parquet();
    el.querySelector('#table').textContent = rows.numRows + ' rows of ' + rows.schema.fields.map((f) => f.name).join(' ');
  };
  model.on('change:label', () => void label());
  model.on('change:config', () => void config());
  model.on('change:table', () => void table());
  await Promise.all([label(), config(), table()]);
}`),
    "text/javascript",
  ],
  // A module view that draws its Parquet table with Plot from
  // await model.get(name).parquet(): an int64 column, a string and a float
  // column with nulls, and a microsecond timestamp. The data/ import is the
  // same file object at mount, and a slice of it reads the file's bytes.
  plotview: [
    Buffer.from(`import * as Plot from 'plot';
import file from 'data/activity';
export async function render({ model, el }) {
  el.innerHTML = '<div id="plot"></div><p id="head"></p>';
  el.dataset.sameFile = String(file === model.get('activity'));
  const draw = async () => {
    const table = await model.get('activity').parquet();
    const plot = Plot.plot({
      marks: [
        Plot.dot(table, { x: 'at', y: 'people', tip: true }),
        Plot.lineY(table, { x: 'at', y: 'score' }),
        Plot.text(table, { x: 'at', y: 'people', text: 'name', dy: -8 }),
      ],
    });
    el.querySelector('#plot').replaceChildren(plot);
    el.dataset.xScale = plot.scale('x').type;
    el.dataset.draws = String(Number(el.dataset.draws ?? 0) + 1);
  };
  model.on('change:activity', () => void draw());
  await draw();
  const head = await file.slice(0, 4).text();
  el.querySelector('#head').textContent = head + ' of ' + file.size;
}`),
    "text/javascript",
  ],
  // A module view that draws a CSV source with Plot from
  // await model.get(name).csv(): typed rows with a columns list.
  csvview: [
    Buffer.from(`import * as Plot from 'plot';
export async function render({ model, el }) {
  el.innerHTML = '<div id="plot"></div><p id="rows"></p>';
  const rows = await model.get('cities').csv();
  const plot = Plot.plot({ marks: [Plot.dot(rows, { x: 'founded', y: 'people' })] });
  el.querySelector('#plot').replaceChildren(plot);
  el.dataset.xScale = plot.scale('x').type;
  el.querySelector('#rows').textContent = [
    rows.length, rows.columns.join(' '), rows[0].city, typeof rows[0].people,
    rows[0].founded instanceof Date, rows[1].open, rows[2].people,
  ].join('|');
}`),
    "text/javascript",
  ],
  cities: [
    Buffer.from(
      'city,people,founded,open\n"Oslo, NO",709000,1040-01-01,true\nBergen,291000,1070-01-01,false\nTromsø,,1794-01-01,true\n',
    ),
    "text/csv",
  ],
  // Plot as a Page-owned import, bundled below.
  plotlib: [Buffer.alloc(0), "text/javascript"],
  // A module view that reads its file once through the import and never
  // listens for changes: a data change mounts it again.
  modonce: [
    Buffer.from(`import file from 'data/label';
export async function render({ el }) {
  const text = await file.text();
  el.innerHTML = '<p id="once"></p>';
  el.querySelector('#once').textContent = text;
}`),
    "text/javascript",
  ],
  label1: [Buffer.from("first label"), "application/octet-stream"],
  label2: [Buffer.from("second label"), "application/octet-stream"],
  config1: [Buffer.from('{"greeting":"hello"}'), "application/octet-stream"],
  config2: [Buffer.from('{"greeting":"howdy"}'), "application/octet-stream"],
  table1: [Buffer.from(parquetFixture({ days: 5 })), "application/vnd.apache.parquet"],
  table2: [Buffer.from(parquetFixture({ days: 9 })), "application/vnd.apache.parquet"],
  broken: [
    Buffer.from('export default {initialize(){throw Error("intentional failure")},render(){}}'),
    "text/javascript",
  ],
  "plotly-example": [Buffer.from(plotlyExample[1]), "text/javascript"],
  "plotly-scene": [
    Buffer.from(`import Plotly from "plotly.js";
export async function render({el}) {
  await Plotly.newPlot(el, [{type:"scatter3d", mode:"markers", x:[1,2,3], y:[3,1,2], z:[1,3,2]}], {height:400});
  el.on("plotly_relayout", event => {
    if (event["scene.camera"]) el.dataset.camera = JSON.stringify(event["scene.camera"]);
  });
  return () => Plotly.purge(el);
}`),
    "text/javascript",
  ],
  // A module view that imports a library from this origin's catalog.
  libview: [
    Buffer.from(`import { shout } from 'catalog-shout';
export function render({ el }) {
  const p = document.createElement('p');
  p.id = 'library-result';
  p.textContent = shout('from the page origin');
  el.append(p);
}`),
    "text/javascript",
  ],
};
// The library catalog the page's origin serves: one module and its manifest,
// in the layout a build writes (scripts/library-catalog.mjs).
const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");
const libraryModule = "export const shout = (s) => s.toUpperCase();\n";
const libraryManifest =
  JSON.stringify(
    { imports: { "catalog-shout": "shout.js" }, files: { "shout.js": sha256Hex(libraryModule) } },
    null,
    2,
  ) + "\n";
const libraryRevision = sha256Hex(libraryManifest);
const chartCatalog = await buildLibraryCatalog(process.cwd(), {
  entries: [
    "@nteract/view",
    "plotly.js",
    "react",
    "react/jsx-runtime",
    "react-dom/client",
    "@observablehq/plot",
    "d3",
    "@/components/ui/figure",
    "@/components/ui/select",
    "@/components/ui/toggle-group",
    "@/components/ui/toggle",
  ],
});
const libraryAssets = {
  async fetch(request) {
    const pathname = new URL(request.url).pathname;
    if (pathname.startsWith(`/catalog/${chartCatalog.revision}/`)) {
      const bytes = chartCatalog.files.get(pathname.split("/").at(-1));
      if (bytes) return new Response(bytes);
    }
    const file = {
      [`/catalog/${libraryRevision}/shout.js`]: [libraryModule, "text/javascript"],
      [`/catalog/${libraryRevision}/manifest.json`]: [libraryManifest, "application/json"],
    }[new URL(request.url).pathname];
    return file
      ? new Response(file[0], { headers: { "content-type": file[1] } })
      : new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
  },
};
entries.plotlib[0] = Buffer.from(
  (
    await build({
      stdin: { contents: 'export * from "@observablehq/plot";', resolveDir: process.cwd() },
      bundle: true,
      format: "esm",
      minify: true,
      write: false,
    })
  ).outputFiles[0].contents,
);
let description = "Synthetic C4 tone and test heatmap data; browser integration fixture.";
if (process.env.PAGES_OUTPUT_CDN) {
  const { tableFromArrays, tableToIPC } = await import("apache-arrow");
  await import("#sift-wasm");
  const { write_parquet_ipc } = await import("@nteract/sift/wasm");
  let rows = Array.from({ length: 40 * 80 }, (_, i) => ({
    frame: Math.floor(i / 80),
    band: i % 80,
    code: Math.round(7 + 7 * Math.sin(i / 30)),
    time_seconds: Math.floor(i / 80) * 0.05,
  }));
  if (process.env.PAGES_OUTPUT_ARTIFACT) {
    assert.ok(
      process.env.PAGES_OUTPUT_WAV,
      "PAGES_OUTPUT_WAV must identify the original recording",
    );
    const artifact = JSON.parse(await readFile(process.env.PAGES_OUTPUT_ARTIFACT, "utf8"));
    const original = await readFile(process.env.PAGES_OUTPUT_WAV);
    const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
    assert.equal(hash(original), artifact.source.sha256, "Original WAV provenance");
    assert.equal(
      hash(Buffer.from(artifact.native.q.flat())),
      artifact.native.tensor_sha256,
      "Native tensor provenance",
    );
    entries.recording = [original, "audio/wav"];
    rows = artifact.native.q.flatMap((bands, frame) =>
      bands.map((code, band) => ({
        frame,
        band,
        code,
        time_seconds: artifact.timing.frame_centers_seconds[frame],
      })),
    );
    description = `Original ${artifact.source.task_id} recording and actual native Inkling dMel. WAV and tensor SHA-256 verified.`;
  }
  const table = tableFromArrays(
    Object.fromEntries(
      ["frame", "band", "code", "time_seconds"].map((k) => [k, rows.map((r) => r[k])]),
    ),
  );
  entries.dmel = [
    Buffer.from(write_parquet_ipc(tableToIPC(table))),
    "application/vnd.apache.parquet",
  ];
  entries.example = [
    Buffer.from(await readFile(new URL("../output/audio-example.mjs", import.meta.url))),
    "text/javascript",
  ];
}
const assets = new Map();
const versions = {};
for (const [name, [bytes, media_type]] of Object.entries(entries)) {
  const asset_id = createHash("sha256").update(bytes).digest("hex");
  assets.set(asset_id, { bytes, media_type });
  versions[name] = { asset_id, media_type, revision: "1" };
}
// A module view resolves bare specifiers through the frame's import map: a
// Page import, a bound data/ file and, on the local shell, a library the page
// supplies in the mount payload. The page's own origin serves that library at
// /catalog/<revision>/ through the Pages Worker's route (libraryCatalogResponse).
const moduleEntry = `import { greet } from 'page-greeting';
import file from 'data/sample';
${process.env.PAGES_OUTPUT_LIVE ? "const shout = (s) => s;" : "import { shout } from 'catalog-shout';"}
export async function render({ el, signal }) {
  const bytes = await file.read(6, 5, signal);
  const p = document.createElement('p');
  p.id = 'module-result';
  p.textContent = shout(greet(new TextDecoder().decode(bytes))) + ' of ' + file.byteLength;
  el.append(p);
}`;
const moduleView = {
  entry: moduleEntry,
  greeting: "export const greet = (name) => 'hello ' + name;",
  file: "hello frame bytes",
};
// A module view with text, an inline SVG and a canvas it paints, for the
// snapshot check. With its own handler it answers a 7x3 PNG.
const snapshotEntry = (withHandler) => `export async function render({ el, host }) {
  el.innerHTML = '<h2 style="font:24px sans-serif;color:#123456;margin:8px">Snapshot view</h2>' +
    '<svg width="120" height="60"><rect width="120" height="60" fill="#cc3333"/></svg>';
  const canvas = document.createElement('canvas');
  canvas.width = 100;
  canvas.height = 50;
  const context = canvas.getContext('2d');
  context.fillStyle = '#3366cc';
  context.fillRect(0, 0, 100, 50);
  el.append(canvas);
  ${
    withHandler
      ? `host.onSnapshot(async () => {
    const small = document.createElement('canvas');
    small.width = 7;
    small.height = 3;
    small.getContext('2d').fillRect(0, 0, 7, 3);
    const blob = await new Promise((resolve) => small.toBlob(resolve, 'image/png'));
    return { bytes: new Uint8Array(await blob.arrayBuffer()), width: 7, height: 3 };
  });`
      : ""
  }
}`;
const fixture = `import { BehaviorSubject } from 'rxjs';
import { mountModuleOutput } from '@nteract/output-frame';
import { FRAME_RUNTIME } from './.output-dist/frame-runtime.mjs';
import { FRAME_RASTERIZER } from './.output-dist/frame-rasterizer.mjs';
import { Wordgard, Decoration } from 'wordgard/editor';
import { rangeHighlights } from './viewer/range-highlights.ts';
import { GardState, GardSelection } from 'wordgard/state';
import { Leaf } from 'wordgard/doc';
import { schema, Paragraph, PagesView } from './viewer/wordgard-model.ts';
import { wordgardViews } from './viewer/wordgard-views.ts';
import { mount } from './viewer/view-output.ts';
import { normalizedBytes } from './viewer/normalized-bytes.ts';
import { themeStore } from './viewer/theme.ts';
themeStore.setMode(${JSON.stringify(process.env.PAGES_OUTPUT_SERVE ? "system" : "light")});
const appearance=document.querySelector('#appearance');appearance.value=themeStore.getSnapshot().mode;
appearance.addEventListener('change',()=>themeStore.setMode(appearance.value));
const versions=${JSON.stringify(versions)};
const changes=new BehaviorSubject(0);
const view={view_id:'audio',title:'Audio exploration',media_type:'application/vnd.nteract.module-view.v1+json',spec:{module:{source_id:'code'},data:{recording:{source_id:'recording',as:'bytes'}}},revision:'1'};
const view$=new BehaviorSubject({status:'ready',view});
let failNext=false;
const decoded=new Map();
const sources={pageId:'${pageId}',request:(...args)=>{if(failNext){failNext=false;return Promise.resolve(new Response('not yet',{status:503}))}return fetch(...args)},versions:()=>changes,resolve:b=>versions[b.source_id],
  // These sources are all stored files, so none has a live table's rows.
  columnsOf:()=>undefined,
  sharedResolver:(decode,{format='parquet'}={})=>({async load(v){
    const limits=${JSON.stringify(DATAFRAME_LIMITS)};
    const key=format+' '+v.asset_id;
    if(!decoded.has(key))decoded.set(key,fetch('/assets/'+v.asset_id).then(r=>r.arrayBuffer()).then(async b=>decode(await normalizedBytes(v,new Uint8Array(b),limits,{asCsv:format==='csv'}),limits)));
    return {table:await decoded.get(key),...v};
  }})};
const handle=mount(document.querySelector('main'),{view$,sources,sourcesAnswer$:null});
let editor; let highlight=null; const permissions=new GardState.Compartment();
window.fixture={editor(){
  handle.destroy();
  window.fixture.counter();
  const node=PagesView.of({view_id:'audio'});
  editor=new Wordgard({parent:document.querySelector('main'),state:GardState.create({
    doc:schema.doc([node,Paragraph.create([Leaf.text('Outside the widget')])]),
    config:[permissions.of([GardState.readOnly.of(false),Wordgard.editable.of(true)]),Decoration.Range.source.of(state=>Decoration.Range.set(highlight?rangeHighlights(state.doc,0,1,highlight):[])),schema.elements.map(e=>GardState.schemaElement.of(e)),wordgardViews({eager:true, sources, views:{hold:()=>({view$,release(){}})}})]
  })});
  window.fixture.highlight=value=>{highlight=value;editor.dispatch({});editor.flush()};
  window.fixture.focus=()=>editor.focus();
  window.fixture.readonly=value=>{editor.dispatch({effects:permissions.reconfigure([GardState.readOnly.of(value),Wordgard.editable.of(!value)])});editor.flush()};
  window.fixture.select=selected=>{editor.dispatch({selection:selected?GardSelection.node(0,node):GardSelection.cursor(2)});editor.flush()};
},unavailable(){view$.next({status:'ready',view:{...view,spec:{}}})},counter(composed=false){
  view$.next({status:'ready',view:{...view,
    spec:composed ? {module:{source_id:'composed'},state:{child:'anywidget:counter'},models:{counter:{module:{source_id:'counter'},stylesheet:{source_id:'counterstyle'},state:{count:42}}}} : {module:{source_id:'counter'},stylesheet:{source_id:'counterstyle'},state:{count:42}}
  }});
},audio(){view$.next({status:'ready',view})},layout(){versions.code=versions.layout;changes.next(4)},transient(){failNext=true;versions.code=versions.code2;changes.next(3)},moduleView(){
  const el=document.createElement('div');el.id='module-view2';document.body.append(el);
  versions.label=versions.label1;versions.config=versions.config1;versions.table=versions.table1;
  const moduleView$=new BehaviorSubject({status:'ready',view:{view_id:'chart',title:'Module data',media_type:'application/vnd.nteract.module-view.v1+json',spec:{module:{source_id:'modview'},data:{label:{source_id:'label'},config:{source_id:'config'},table:{source_id:'table'}}},revision:'1'}});
  const moduleHandle=mount(el,{view$:moduleView$,sources,sourcesAnswer$:null});
  window.fixture.moveData=()=>{versions.label=versions.label2;versions.config=versions.config2;versions.table=versions.table2;changes.next(5)};
  window.fixture.endModuleView=()=>{moduleHandle.destroy();el.remove()};
},onceView(){
  const el=document.createElement('div');el.id='module-view3';document.body.append(el);
  versions.label=versions.label1;
  const onceView$=new BehaviorSubject({status:'ready',view:{view_id:'once',title:'Read once',media_type:'application/vnd.nteract.module-view.v1+json',spec:{module:{source_id:'modonce'},data:{label:{source_id:'label'}}},revision:'1'}});
  const onceHandle=mount(el,{view$:onceView$,sources,sourcesAnswer$:null});
  window.fixture.moveOnce=()=>{versions.label=versions.label2;changes.next(6)};
  window.fixture.endOnceView=()=>{onceHandle.destroy();el.remove()};
},plotView(){
  const el=document.createElement('div');el.id='module-view4';document.body.append(el);
  versions.activity=versions.table1;
  const plotView$=new BehaviorSubject({status:'ready',view:{view_id:'plot',title:'Plot from a table',media_type:'application/vnd.nteract.module-view.v1+json',spec:{module:{source_id:'plotview'},imports:{plot:{source_id:'plotlib'}},data:{activity:{source_id:'activity'}}},revision:'1'}});
  const plotHandle=mount(el,{view$:plotView$,sources,sourcesAnswer$:null});
  window.fixture.movePlot=()=>{versions.activity=versions.table2;changes.next(7)};
  window.fixture.endPlotView=()=>{plotHandle.destroy();el.remove()};
},csvView(){
  const el=document.createElement('div');el.id='module-view5';document.body.append(el);
  const csvView$=new BehaviorSubject({status:'ready',view:{view_id:'csv',title:'Plot from a CSV',media_type:'application/vnd.nteract.module-view.v1+json',spec:{module:{source_id:'csvview'},imports:{plot:{source_id:'plotlib'}},data:{cities:{source_id:'cities'}}},revision:'1'}});
  const csvHandle=mount(el,{view$:csvView$,sources,sourcesAnswer$:null});
  window.fixture.endCsvView=()=>{csvHandle.destroy();el.remove()};
},libraryView(pin, sourceId="libview", data={}){
  const el=document.createElement('div');el.id='library-view';el.className='wordgard-view-embed';document.body.append(el);
  const libraryView$=new BehaviorSubject({status:'ready',view:{view_id:'lib',title:'Library view',media_type:'application/vnd.nteract.module-view.v1+json',spec:{module:{source_id:sourceId},data},catalog_revision:pin,revision:'1'}});
  const libraryHandle=mount(el,{view$:libraryView$,sources,sourcesAnswer$:null});
  window.fixture.updateRuns=()=>{versions.runs=versions.updatedRuns;changes.next(8)};
  window.fixture.endLibraryView=()=>{libraryHandle.destroy();el.remove()};
},example(){versions.code=versions.example;view$.next({status:'ready',view:{...view,spec:{module:{source_id:'code'},data:{recording:{source_id:'recording',as:'bytes'},dmel:{source_id:'dmel',as:'bytes'}},state:{description:${JSON.stringify(description)}}}}})},module(integrity){
  const view=${JSON.stringify(moduleView)};
  const text=s=>new TextEncoder().encode(s);
  const file=text(view.file);
  const el=document.createElement('div');el.id='module-view';document.body.append(el);
  const shout=location.origin+'/catalog/${libraryRevision}/shout.js';
  const libraries=${process.env.PAGES_OUTPUT_LIVE ? "undefined" : "{'catalog-shout':shout}"};
  const libraryIntegrity=integrity?{[shout]:integrity}:undefined;
  const output=mountModuleOutput(el,{kind:'module',title:'Module view',assets:{entry:{bytes:text(view.entry),mediaType:'text/javascript'}},imports:{'page-greeting':{bytes:text(view.greeting),mediaType:'text/javascript'}},libraries,libraryIntegrity,libraryPreloads:libraries && integrity ? [shout] : undefined},{
    frameUrl:${JSON.stringify(configuredFrameUrl)},runtime:FRAME_RUNTIME,hostContext:{theme:'light'},
    files:{'data/sample':{mimeType:'text/plain',byteLength:file.byteLength,read:async(offset,length)=>file.slice(offset,offset+length),bytes:async()=>file.slice()}},
    onState:(state,error)=>{el.dataset.outputState=state;if(error)el.dataset.error=error},
  });
  window.fixture.endModule=()=>{output.destroy();el.remove()};
},async snapshotView(withHandler){
  // Without a handler of its own, the frame draws the view with the
  // rasterizer the request carries.
  const entry=withHandler?${JSON.stringify(snapshotEntry(true))}:${JSON.stringify(snapshotEntry(false))};
  const el=document.createElement('div');el.id='snapshot-view';el.style.width='480px';document.body.append(el);
  const ready=Promise.withResolvers();
  const output=mountModuleOutput(el,{kind:'module',title:'Snapshot view',assets:{entry:{bytes:new TextEncoder().encode(entry),mediaType:'text/javascript'}}},{
    frameUrl:${JSON.stringify(configuredFrameUrl)},runtime:FRAME_RUNTIME,hostContext:{theme:'light'},
    onState:(state,error)=>{if(state==='ready')ready.resolve();if(state==='failed')ready.reject(Error(error))},
  });
  try{
    await ready.promise;
    const snapshot=await output.snapshot({scale:2,timeoutMs:15000,rasterizer:FRAME_RASTERIZER});
    if(!snapshot)return null;
    // Decode it here and count its distinct colours: a picture of the view
    // is not one flat colour.
    const bitmap=await createImageBitmap(new Blob([snapshot.bytes],{type:'image/png'}));
    const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;
    const context=canvas.getContext('2d');context.drawImage(bitmap,0,0);
    const pixels=context.getImageData(0,0,canvas.width,canvas.height).data;
    const colours=new Set();
    for(let i=0;i<pixels.length&&colours.size<64;i+=4*7)colours.add(pixels[i]+','+pixels[i+1]+','+pixels[i+2]+','+pixels[i+3]);
    return {width:snapshot.width,height:snapshot.height,pixelWidth:bitmap.width,colours:colours.size};
  }finally{output.destroy();el.remove()}
},bootFailure(){
  const el=document.createElement('div');el.id='boot-failure';document.body.append(el);
  const output=mountModuleOutput(el,{kind:'module',assets:{entry:{bytes:new TextEncoder().encode('export function render() {}'),mediaType:'text/javascript'}}},{
    frameUrl:${JSON.stringify(configuredFrameUrl)},runtime:'throw Error("a runtime that does not start")',hostContext:{theme:'light'},
    timeoutMs:60000,bootTimeoutMs:60000,
    onState:(state,error)=>{el.dataset.outputState=state;if(error)el.dataset.error=error},
  });
  window.fixture.endBootFailure=()=>{output.destroy();el.remove()};
},change(){versions.recording=versions.recording2;changes.next(1)},fail(){versions.code=versions.broken;changes.next(2)},destroy:()=>handle.destroy()};
${process.env.PAGES_OUTPUT_SERVE ? "window.fixture.example();" : ""}`;
const result = await build({
  stdin: { contents: fixture, resolveDir: process.cwd(), sourcefile: "output-fixture.mjs" },
  plugins: [browserSiftPlugin(process.cwd()), browserMermaidPlugin(process.cwd())],
  bundle: true,
  format: "esm",
  write: false,
  // As scripts/build.mjs defines it: the catalog this origin serves.
  define: { __PAGES_LIBRARY_CATALOG__: JSON.stringify(libraryRevision) },
});
const siftWasm = await readFile(siftWasmPath(process.cwd()));
const siftCsvWasm = await readFile(siftCsvWasmPath(process.cwd()));
const server = createServer(async (req, res) => {
  if (req.url.startsWith("/catalog/")) {
    // The Pages Worker's library route, over this origin's catalog.
    const response = await libraryCatalogResponse(
      new Request(`http://${req.headers.host}${req.url}`, { method: req.method }),
      { ASSETS: libraryAssets },
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
    return;
  }
  if (req.url === "/styles.css") {
    res.setHeader("Content-Type", "text/css");
    res.end(baseStyle + "\n" + tokens);
    return;
  }
  if (["/wordgard.css", "/wordgard-prose.css", "/code-highlight.css"].includes(req.url)) {
    res.setHeader("Content-Type", "text/css");
    res.end(await readFile(new URL("../viewer" + req.url, import.meta.url)));
    return;
  }
  if (req.url === "/app.js") {
    res.setHeader("Content-Type", "text/javascript");
    res.end(result.outputFiles[0].text);
    return;
  }
  if (req.url === "/sift.wasm" || req.url === "/sift-csv.wasm") {
    res.setHeader("Content-Type", "application/wasm");
    res.end(req.url === "/sift.wasm" ? siftWasm : siftCsvWasm);
    return;
  }
  const asset = assets.get(req.url.split("/").at(-1));
  if (asset) {
    // As the Page asset route serves them: a Parquet file as its own type.
    res.setHeader(
      "Content-Type",
      asset.media_type === "application/vnd.apache.parquet"
        ? asset.media_type
        : "application/octet-stream",
    );
    res.setHeader("X-Pages-Media-Type", asset.media_type);
    // Ranged reads, as the Page asset route serves a Parquet file.
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
    if (range) {
      const [start, end] = [Number(range[1]), Number(range[2])];
      res.statusCode = 206;
      res.setHeader("Content-Range", `bytes ${start}-${end}/${asset.bytes.length}`);
      res.setHeader("Content-Length", end - start + 1);
      res.end(asset.bytes.subarray(start, end + 1));
      return;
    }
    res.setHeader("Content-Length", asset.bytes.length);
    res.end(req.method === "HEAD" ? undefined : asset.bytes);
    return;
  }
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; frame-src ${new URL(configuredFrameUrl).origin}`,
  );
  res.end(
    `<!doctype html><meta name="pages-output-frame-url" content="${configuredFrameUrl}"><meta name="viewport" content="width=device-width"><title>Audio exploration</title><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/wordgard.css"><link rel="stylesheet" href="/wordgard-prose.css"><label style="max-width:900px;margin:20px auto">Appearance <select id="appearance"><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label><main style="max-width:900px;margin:30px auto;font:16px system-ui"></main><script type="module" src="/app.js"></script>`,
  );
});
await new Promise((resolve) =>
  server.listen(Number(process.env.PAGES_OUTPUT_PORT ?? 0), "127.0.0.1", resolve),
);
pageOrigin = `http://127.0.0.1:${server.address().port}`;
const closeServers = async () => {
  await new Promise((resolve) => server.close(resolve));
  if (frameServer) await new Promise((resolve) => frameServer.close(resolve));
};
if (process.env.PAGES_OUTPUT_SERVE) {
  console.log(`Demo: ${pageOrigin}`);
  await new Promise((resolve) => process.once("SIGINT", resolve));
  await closeServers();
  process.exit(0);
}
const engines = { chromium, firefox, webkit };
const engine = process.env.PAGES_OUTPUT_BROWSER || "chromium";
assert.ok(
  Object.hasOwn(engines, engine),
  `PAGES_OUTPUT_BROWSER must be one of chromium, firefox or webkit`,
);
const browser = await launchSmokeBrowser({ engine: engines[engine] });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 850 }, hasTouch: true });
  await page.emulateMedia({ colorScheme: "dark" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // Console errors from the page and its frames, reported when a check fails.
  const consoleErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await expect(page.locator(".pages-anywidget-view")).toHaveAttribute("data-output-state", "ready");
  // A module view's entry imports a Page import, a data/ file and a library
  // by bare name. All three resolve through the import map the frame runtime
  // appends at mount; the library's integrity is in that map too.
  const integrityOf = (text) => "sha256-" + createHash("sha256").update(text).digest("base64");
  await page.evaluate((integrity) => window.fixture.module(integrity), integrityOf(libraryModule));
  const moduleHost = page.locator("#module-view");
  await expect
    .poll(async () => moduleHost.evaluate((el) => el.dataset.error ?? el.dataset.outputState))
    .toBe("ready");
  await expect(page.frameLocator("#module-view iframe").locator("#module-result")).toHaveText(
    process.env.PAGES_OUTPUT_LIVE ? "hello frame of 17" : "HELLO FRAME of 17",
  );
  await page.evaluate(() => window.fixture.endModule());
  if (!process.env.PAGES_OUTPUT_LIVE) {
    // A preloaded library whose bytes differ from its integrity value does not load,
    // and the view fails.
    await page.evaluate(
      (integrity) => window.fixture.module(integrity),
      integrityOf("other bytes"),
    );
    await expect
      .poll(async () => moduleHost.evaluate((el) => el.dataset.outputState))
      .toBe("failed");
    await page.evaluate(() => window.fixture.endModule());
    // A module view through the Pages viewer that pins a catalog: the viewer
    // reads that catalog's manifest from this origin, checks its sha256, and
    // the frame imports the library from /catalog/ on this origin.
    await page.evaluate((pin) => window.fixture.libraryView(pin), libraryRevision);
    const libraryView = page.locator("#library-view .pages-anywidget-view");
    await expect
      .poll(async () =>
        libraryView.evaluate(
          (el) => el.dataset.outputState + " " + el.querySelector("p")?.textContent,
        ),
      )
      .toBe("ready ");
    await expect(page.frameLocator("#library-view iframe").locator("#library-result")).toHaveText(
      "FROM THE PAGE ORIGIN",
    );
    // The frame URL is the plain bootstrap: the map came with the mount.
    assert.equal(
      await page.locator("#library-view iframe").evaluate((frame) => new URL(frame.src).search),
      "",
    );
    await page.evaluate(() => window.fixture.endLibraryView());
    // Exercise the guide's actual React entry and styles with a mouse. In
    // Firefox's touch context, Playwright hover sends mousemove without the
    // pointermove Plot needs. Keep the touch context for the slider checks.
    const mousePage = await browser.newPage({ viewport: { width: 1200, height: 850 } });
    await mousePage.emulateMedia({ colorScheme: "dark" });
    mousePage.on("pageerror", (error) => errors.push(error.message));
    await mousePage.goto(pageOrigin);
    await mousePage.evaluate(
      (pin) =>
        window.fixture.libraryView(pin, "figure-example", { results: { source_id: "runs" } }),
      chartCatalog.revision,
    );
    const comparisonFrame = mousePage.frameLocator("#library-view iframe");
    const figure = comparisonFrame.locator('[data-slot="figure"]');
    await expect(figure).toHaveCSS("display", "flex");
    await expect(figure).toHaveCSS("border-top-width", "0px");
    const readout = figure.getByRole("status");
    const initial = "Base: 50 tasks in 60 minutes · Latest: 63 tasks in 25 minutes";
    await expect(readout).toHaveText(initial);
    await mousePage.setViewportSize({ width: 390, height: 844 });
    await expect(readout).toBeInViewport({ ratio: 1 });
    const metric = figure.getByRole("combobox", { name: "Plot metric" });
    await expect(metric).toHaveText("Tasks");
    const plot = figure.locator('[data-slot="figure-plot"] svg');
    await expect(plot).toBeVisible();
    const bars = plot.locator('g[aria-label="bar"] rect');
    await expect(bars).toHaveCount(2);
    const colors = await bars.evaluateAll((marks) => marks.map((m) => getComputedStyle(m).fill));
    assert.notEqual(colors[0], colors[1], "the accent and context bars use distinct colors");
    await bars.first().hover();
    await expect(plot.locator('g[aria-label="tip"]')).toContainText("Base 50");
    await metric.press("Enter");
    const minutesOption = comparisonFrame.getByRole("option", { name: "Minutes" });
    await expect(comparisonFrame.getByRole("option", { name: "Tasks" })).toBeFocused();
    await expect(minutesOption).toBeInViewport({ ratio: 1 });
    await mousePage.keyboard.press("End");
    // Radix defers focus after End. Enter selects whichever option still has focus.
    await expect(minutesOption).toBeFocused();
    await mousePage.keyboard.press("Enter");
    await expect(metric).toHaveText("Minutes");
    await expect(readout).toHaveText(initial);
    await mousePage.setViewportSize({ width: 1200, height: 850 });
    await expect(plot).toHaveCount(1);
    await bars.last().hover();
    await expect(plot.locator('g[aria-label="tip"]')).toContainText("Latest 25");
    await mousePage.evaluate(() => window.fixture.updateRuns());
    await expect(readout).toHaveText("Base: 50 tasks in 60 minutes · Next: 65 tasks in 22 minutes");
    await expect(metric).toHaveText("Minutes");
    await expect(bars.last()).toHaveAttribute("fill", "var(--figure-accent)");
    await mousePage.evaluate(() => window.fixture.endLibraryView());
    await mousePage.evaluate(
      (pin) => window.fixture.libraryView(pin, "figure-controls"),
      chartCatalog.revision,
    );
    const tasks = figure.getByRole("radio", { name: "Tasks" });
    const minutes = figure.getByRole("radio", { name: "Minutes" });
    const hasUnderline = (button) =>
      button.evaluate((el) => {
        const line = getComputedStyle(el, "::after");
        return (
          line.content !== "none" &&
          line.height === "2px" &&
          line.backgroundColor === getComputedStyle(el).color
        );
      });
    await expect.poll(() => hasUnderline(tasks)).toBe(true);
    await tasks.press("ArrowRight");
    await expect(minutes).toBeFocused();
    await minutes.press("Space");
    await expect(minutes).toBeChecked();
    await expect.poll(() => hasUnderline(minutes)).toBe(true);
    await expect.poll(() => hasUnderline(tasks)).toBe(false);
    await expect(minutes).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await mousePage.evaluate(() => window.fixture.endLibraryView());
    await mousePage.evaluate(
      (pin) => window.fixture.libraryView(pin, "trace-example"),
      chartCatalog.revision,
    );
    const month = figure.getByRole("slider", { name: "Month" });
    const values = figure.getByRole("status").locator("strong");
    await expect(values).toHaveText(["86%", "73%"]);
    await month.press("Home");
    await expect(values).toHaveText(["54%", "66%"]);
    const april = await plot.evaluate((svg) => svg.scale("x").apply(3));
    await plot.hover({ position: { x: april, y: 50 } });
    await expect(month).toHaveValue("3");
    await expect(values).toHaveText(["74%", "70%"]);
    await mousePage.close();
    await page.evaluate(
      (pin) => window.fixture.libraryView(pin, "plotly-example"),
      chartCatalog.revision,
    );
    const chart = page.frameLocator("#library-view iframe").locator(".js-plotly-plot");
    await expect(chart.locator(".barlayer .point")).toHaveCount(3);
    const caption = libraryView.locator(".pages-chart-title");
    await expect(page.getByRole("figure", { name: "Library view" })).toBeVisible();
    await expect(caption).toBeHidden();
    await libraryView.getByRole("button", { name: "Maximize view" }).click();
    await expect(page.getByRole("dialog", { name: "Library view" })).toBeVisible();
    await expect(caption).toBeVisible();
    await expect(caption).toHaveText("Library view");
    // Plotly receives pointer events on its drag layer above the bars.
    await chart.locator(".barlayer .point path").first().hover({ force: true });
    await expect(chart.locator(".hoverlayer .hovertext").first()).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect
      .poll(() => libraryView.locator("iframe").evaluate((el) => el.getBoundingClientRect().width))
      .toBeLessThanOrEqual(390);
    await libraryView.getByRole("button", { name: "Close expanded view" }).click();
    await expect(caption).toBeHidden();
    await expect
      .poll(async () => {
        const width = await chart
          .locator(".main-svg")
          .first()
          .evaluate((svg) => svg.getBoundingClientRect().width);
        return width > 0 && width <= 390;
      })
      .toBe(true);
    const ticks = chart.locator(".ytick text").first();
    const light = await ticks.evaluate((el) => getComputedStyle(el).fill);
    await page.selectOption("#appearance", "dark");
    await expect.poll(() => ticks.evaluate((el) => getComputedStyle(el).fill)).not.toBe(light);
    await page.selectOption("#appearance", "light");
    await expect.poll(() => ticks.evaluate((el) => getComputedStyle(el).fill)).toBe(light);
    await page.evaluate(() => window.fixture.endLibraryView());
    await page.setViewportSize({ width: 1200, height: 850 });
    if (engine === "chromium") {
      await page.evaluate(
        (pin) => window.fixture.libraryView(pin, "plotly-scene"),
        chartCatalog.revision,
      );
      await libraryView.getByRole("button", { name: "Maximize view" }).click();
      const scene = page.frameLocator("#library-view iframe").locator(".js-plotly-plot");
      const canvas = await scene.locator(".gl-container canvas").first().boundingBox();
      assert.ok(canvas);
      const x = canvas.x + canvas.width / 2;
      const y = canvas.y + canvas.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 70, y + 40, { steps: 12 });
      await page.mouse.up();
      await expect(scene).toHaveAttribute("data-camera", /eye/);
      const camera = await scene.getAttribute("data-camera");
      await libraryView.getByRole("button", { name: "Close expanded view" }).click();
      await expect(scene).toHaveAttribute("data-camera", camera);
      await page.evaluate(() => window.fixture.endLibraryView());
    }
    // A pin this origin does not serve: the view loads the host's current
    // catalog, which its bundle carries, and still draws with its library.
    await page.evaluate(() => window.fixture.libraryView("f".repeat(64)));
    await expect
      .poll(async () =>
        libraryView.evaluate(
          (el) => el.dataset.outputState + " " + el.querySelector("p")?.textContent,
        ),
      )
      .toBe("ready ");
    await expect(page.frameLocator("#library-view iframe").locator("#library-result")).toHaveText(
      "FROM THE PAGE ORIGIN",
    );
    await page.evaluate(() => window.fixture.endLibraryView());
  }
  // A view with no snapshot handler of its own is drawn by the rasterizer
  // the request carries, inside the sandboxed frame under its real CSP. A
  // view with a handler answers with its handler.
  {
    const drawn = await page.evaluate(() => window.fixture.snapshotView(false));
    console.log(`${engine}: fallback snapshot ${JSON.stringify(drawn)}`);
    assert.ok(
      drawn,
      `${engine}: the frame rasterizer drew nothing. Console errors:\n${consoleErrors.join("\n")}`,
    );
    assert.equal(drawn.width, 480, "the picture is the view's full CSS width");
    assert.equal(drawn.pixelWidth, 960, "at scale 2");
    assert.ok(drawn.height > 0 && drawn.height <= 960);
    assert.ok(drawn.colours > 2, `${engine}: the picture is one flat colour`);
    const handled = await page.evaluate(() => window.fixture.snapshotView(true));
    assert.deepEqual(
      handled && { width: handled.width, height: handled.height },
      { width: 7, height: 3 },
      "a view's own handler wins over the rasterizer",
    );
  }
  // A runtime that throws: the bootstrap reports it at once, long before
  // either time limit, and the host says the frame did not start.
  if (!process.env.PAGES_OUTPUT_LIVE) {
    await page.evaluate(() => window.fixture.bootFailure());
    await expect(page.locator("#boot-failure")).toHaveAttribute("data-error", BOOT_FAILURE, {
      timeout: 10000,
    });
    await page.evaluate(() => window.fixture.endBootFailure());
    // The frame reports the runtime's own error; nothing else may fail.
    const expected = errors.findIndex((message) => /a runtime that does not start/.test(message));
    if (expected !== -1) errors.splice(expected, 1);
  }
  // A module view through the Pages viewer: its model holds a whole file and
  // a Parquet table. Moving both sources updates them through
  // change: listeners in the same frame, with the view's own state intact.
  await page.evaluate(() => window.fixture.moduleView());
  const dataView = page.locator("#module-view2 .pages-anywidget-view");
  await expect(dataView).toHaveAttribute("data-output-state", "ready");
  const dataFrame = page.frameLocator("#module-view2 iframe");
  await expect(dataFrame.locator("#label")).toHaveText("first label");
  await expect(dataFrame.locator("#config")).toHaveText("hello");
  const columns = "day at at_ms people name score";
  await expect(dataFrame.locator("#table")).toHaveText(`5 rows of ${columns}`);
  await dataFrame.locator("#count").click();
  await dataFrame.locator("#count").click();
  await expect(dataFrame.locator("#count")).toHaveText("2");
  await page.locator("#module-view2 iframe").evaluate((frame) => {
    frame.dataset.marker = "kept";
  });
  await page.evaluate(() => window.fixture.moveData());
  await expect(dataFrame.locator("#label")).toHaveText("second label");
  await expect(dataFrame.locator("#config")).toHaveText("howdy");
  await expect(dataFrame.locator("#table")).toHaveText(`9 rows of ${columns}`);
  await expect(page.locator("#module-view2 iframe")).toHaveCount(1);
  await expect(page.locator("#module-view2 iframe")).toHaveAttribute("data-marker", "kept");
  await expect(dataFrame.locator("#count")).toHaveText("2");
  await expect(dataView).toHaveAttribute("data-output-state", "ready");
  await page.evaluate(() => window.fixture.endModuleView());
  // A module view that reads its file once and never listens is mounted
  // again when that file changes, and shows the new value.
  await page.evaluate(() => window.fixture.onceView());
  const onceView = page.locator("#module-view3 .pages-anywidget-view");
  await expect(onceView).toHaveAttribute("data-output-state", "ready");
  const onceFrame = page.frameLocator("#module-view3 iframe");
  await expect(onceFrame.locator("#once")).toHaveText("first label");
  await page.locator("#module-view3 iframe").evaluate((frame) => {
    frame.dataset.marker = "first";
  });
  await page.evaluate(() => window.fixture.moveOnce());
  await expect(onceFrame.locator("#once")).toHaveText("second label");
  await expect(page.locator("#module-view3 iframe")).toHaveCount(1);
  await expect(page.locator("#module-view3 iframe")).not.toHaveAttribute("data-marker", "first");
  await expect(onceView).toHaveAttribute("data-output-state", "ready");
  await page.evaluate(() => window.fixture.endOnceView());
  // A module view draws its Parquet table with Plot from model.get, with an
  // int64, a string and a nullable float column on a time axis. A new file
  // redraws through the listener in the same frame. The data/ import reads
  // the Parquet file itself.
  await page.evaluate(() => window.fixture.plotView());
  const plotView = page.locator("#module-view4 .pages-anywidget-view");
  await expect
    .poll(async () =>
      plotView.evaluate((el) => el.dataset.outputState + " " + el.querySelector("p")?.textContent),
    )
    .toBe("ready ");
  const plotFrame = page.frameLocator("#module-view4 iframe");
  const plotMain = plotFrame.locator("main");
  await expect(plotMain.locator("svg circle")).toHaveCount(5);
  await expect(plotMain.locator("svg path[d]").first()).toBeAttached();
  await expect(plotMain.locator("svg text").filter({ hasText: "day 3" })).toHaveCount(1);
  for (const mode of ["dark", "light"]) {
    await page.getByLabel("Appearance").selectOption(mode);
    await expect(plotFrame.locator("html")).toHaveAttribute("data-theme", mode);
    const point = plotMain.locator("svg circle").nth(2);
    await point.scrollIntoViewIfNeeded();
    await point.evaluate((circle) => {
      const box = circle.getBoundingClientRect();
      circle.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerType: "mouse",
          clientX: box.x + box.width / 2,
          clientY: box.y + box.height / 2,
        }),
      );
    });
    const tip = plotMain.locator('g[aria-label="tip"]');
    await expect(tip.locator("text")).toBeVisible();
    const surface = await plotFrame
      .locator("html")
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    await expect(tip.locator("path")).toHaveCSS("fill", surface);
    const ink = await plotFrame.locator("html").evaluate((el) => getComputedStyle(el).color);
    await expect(tip.locator("text")).toHaveCSS("fill", ink);
    assert.notEqual(surface, ink);
  }
  await expect(plotMain).toHaveAttribute("data-x-scale", "utc");
  await expect(plotFrame.locator("#head")).toHaveText(`PAR1 of ${entries.table1[0].length}`);
  await expect(plotMain).toHaveAttribute("data-same-file", "true");
  await page.locator("#module-view4 iframe").evaluate((frame) => {
    frame.dataset.marker = "kept";
  });
  await page.evaluate(() => window.fixture.movePlot());
  await expect(plotMain.locator("svg circle")).toHaveCount(9);
  await expect(plotMain).toHaveAttribute("data-draws", "2");
  await expect(page.locator("#module-view4 iframe")).toHaveCount(1);
  await expect(page.locator("#module-view4 iframe")).toHaveAttribute("data-marker", "kept");
  await expect(plotView).toHaveAttribute("data-output-state", "ready");
  await page.evaluate(() => window.fixture.endPlotView());
  // A module view draws a CSV source with Plot from model.get(name).csv():
  // the page converts it to Arrow IPC with Sift's CSV WASM, and the frame
  // gets typed rows with their columns.
  await page.evaluate(() => window.fixture.csvView());
  const csvView = page.locator("#module-view5 .pages-anywidget-view");
  await expect.poll(async () => csvView.getAttribute("data-output-state")).toBe("ready");
  const csvMain = page.frameLocator("#module-view5 iframe").locator("main");
  await expect(csvMain.locator("#rows")).toHaveText(
    "3|city people founded open|Oslo, NO|number|true|false|",
  );
  await expect(csvMain.locator("svg circle")).toHaveCount(2);
  await expect(csvMain).toHaveAttribute("data-x-scale", "utc");
  await page.evaluate(() => window.fixture.endCsvView());
  await expect(page.getByRole("button", { name: "Retry interactive view" })).toBeHidden();
  const frame = page.frameLocator("iframe");
  await expect(frame.getByRole("heading", { name: "Listen and explore" })).toBeVisible();
  assert.equal(await frame.locator("audio").evaluate((audio) => audio.paused), true);
  await frame.getByRole("slider").click();
  await frame.locator("audio").evaluate(async (audio) => {
    await audio.play();
    audio.pause();
  });
  await frame.getByRole("slider").fill("0.75");
  await expect(frame.locator("output")).toHaveText("0.75");
  assert.ok(await frame.locator("audio").evaluate((a) => Math.abs(a.currentTime - 0.75) < 0.05));
  const themeMatches = async (expected) => {
    await expect(frame.locator("html")).toHaveAttribute("data-theme", expected);
    await expect(frame.locator("main")).toHaveAttribute("data-theme", expected);
    const background = await page
      .locator("html")
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.equal(
      await frame.locator("html").evaluate((el) => getComputedStyle(el).backgroundColor),
      background,
    );
    assert.equal(
      await frame.locator("html").evaluate((el) => getComputedStyle(el).colorScheme),
      expected,
    );
  };
  const frameUrl = await page.locator("iframe").getAttribute("src");
  await themeMatches("light"); // Explicit light wins even though OS is dark.
  await page.getByLabel("Appearance").selectOption("dark");
  await themeMatches("dark");
  await page.getByLabel("Appearance").selectOption("system");
  await themeMatches("dark");
  await page.emulateMedia({ colorScheme: "light" });
  await themeMatches("light");
  await page.emulateMedia({ colorScheme: "dark" });
  await themeMatches("dark");
  await page.getByLabel("Appearance").selectOption("light");
  await themeMatches("light");
  assert.equal(await page.locator("iframe").getAttribute("src"), frameUrl);
  await expect(frame.locator("output")).toHaveText("0.75");
  await page.screenshot({ path: new URL("wide.png", out).pathname });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: new URL("narrow.png", out).pathname });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.evaluate(() => window.postMessage({ type: "error", message: "forged" }, "*"));
  await expect(page.locator(".pages-anywidget-view")).toHaveAttribute("data-output-state", "ready");
  // A new recording is a buffer change: the same frame keeps its local state.
  await page.evaluate(() => window.fixture.change());
  await expect(page.locator(".pages-anywidget-view")).toHaveAttribute("data-output-state", "ready");
  await expect(frame.locator("main")).toHaveAttribute("data-recording-changes", "1");
  assert.equal(await page.locator("iframe").getAttribute("src"), frameUrl);
  await expect(frame.locator("output")).toHaveText("0.75");
  await expect(page.getByRole("button", { name: "Retry interactive view" })).toBeHidden();
  // A code change remounts; its failed load can be retried.
  await page.evaluate(() => window.fixture.transient());
  await expect(page.locator(".pages-anywidget-view")).toHaveAttribute(
    "data-output-state",
    "failed",
  );
  await expect(page.locator("iframe")).toHaveCount(0);
  await page.getByRole("button", { name: "Retry interactive view" }).click();
  await expect(page.locator(".pages-anywidget-view")).toHaveAttribute("data-output-state", "ready");
  if (process.env.PAGES_OUTPUT_CDN) {
    await page.evaluate(() => window.fixture.example());
    await expect(page.locator(".pages-anywidget-view")).toHaveAttribute(
      "data-output-state",
      "ready",
      {
        timeout: 30000,
      },
    );
    await expect(frame.locator("canvas")).toBeVisible();
    await page.screenshot({ path: new URL("dmel-narrow.png", out).pathname });
    await page.setViewportSize({ width: 1200, height: 850 });
    await page.screenshot({ path: new URL("dmel-wide.png", out).pathname });
    await page.getByLabel("Appearance").selectOption("dark");
    await expect(frame.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: new URL("dmel-dark.png", out).pathname });
    await page.getByLabel("Appearance").selectOption("light");
  }
  await page.evaluate(() => window.fixture.layout());
  await expect(page.locator(".pages-anywidget-view")).toHaveAttribute("data-output-state", "ready");
  const assertFits = async () => {
    await expect
      .poll(async () =>
        frame.locator("html").evaluate((html) => ({
          overflowX: html.scrollWidth - html.clientWidth,
          scrollbarWidth: innerWidth - html.clientWidth,
          overflowY: html.scrollHeight - html.clientHeight,
          inset: document.body.getBoundingClientRect().left,
          heightDifference: Math.abs(innerHeight - document.body.getBoundingClientRect().height),
        })),
      )
      .toMatchObject({ overflowX: 0, overflowY: 0, scrollbarWidth: 0, inset: 0 });
    // ResizeObserver -> MessagePort -> parent style is asynchronous. Wait for
    // that delivered measurement after changing the viewport, not just ready.
    await expect
      .poll(
        async () => {
          const gap = await frame
            .locator("body")
            .evaluate((body) => innerHeight - body.getBoundingClientRect().height);
          return gap >= 0 && gap < 1;
        },
        { message: "Frame fits its measured content without guessed padding" },
      )
      .toBe(true);
  };
  for (const width of [1200, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await assertFits();
    assert.ok((await page.locator("iframe").boundingBox()).height > 1600);
    const slider = frame.getByRole("slider", { name: "Selection" });
    assert.ok((await slider.boundingBox()).height >= 44);
    await expect(slider).toHaveCSS("touch-action", "pan-y pinch-zoom");
    await slider.tap({ position: { x: (await slider.boundingBox()).width * 0.8, y: 5 } });
    assert.ok(Number(await slider.inputValue()) > 5, "Touch near the track hits the larger target");
    await slider.fill("8");
    await expect(slider).toHaveValue("8");
    await frame.getByRole("button", { name: "Toggle height" }).click();
    await expect
      .poll(async () => (await page.locator("iframe").boundingBox()).height)
      .toBeLessThan(700);
    await assertFits();
    const region = frame.getByRole("region", { name: "Wide results" });
    const scroll = await region.evaluate((el) => {
      el.scrollLeft = 100;
      el.scrollTop = 50;
      return { x: el.scrollLeft, y: el.scrollTop };
    });
    assert.deepEqual(scroll, { x: 100, y: 50 });
    await page.screenshot({ path: new URL(`layout-${width}.png`, out).pathname });
    await frame.getByRole("button", { name: "Toggle height" }).click();
    await expect
      .poll(async () => (await page.locator("iframe").boundingBox()).height)
      .toBeGreaterThan(1600);
  }
  // This frontend is the unchanged upstream getting-started widget. It knows
  // nothing about Pages, our transport, theme extensions or source bindings.
  await page.evaluate(() => window.fixture.counter());
  await expect(frame.getByRole("button", { name: "count is 42" })).toBeVisible();
  await expect(frame.getByRole("button")).toHaveCSS("background-color", "rgb(234, 88, 12)");
  await frame.getByRole("button").click();
  await expect(frame.getByRole("button")).toHaveText("count is 43");
  await page.getByLabel("Appearance").selectOption("dark");
  await expect(frame.getByRole("button")).toHaveText("count is 43");
  await page.screenshot({ path: new URL("upstream-counter-narrow.png", out).pathname });
  await page.evaluate(() => window.fixture.counter(true));
  await expect(frame.getByRole("button", { name: "count is 42" })).toHaveCount(2);
  await frame.getByRole("button").first().click();
  await expect(frame.getByRole("button", { name: "count is 43" })).toHaveCount(2);
  await page.setViewportSize({ width: 1200, height: 850 });
  await page.screenshot({ path: new URL("upstream-composed-wide.png", out).pathname });
  await page.getByLabel("Appearance").selectOption("light");
  await page.evaluate(() => window.fixture.audio());
  await expect(page.locator(".pages-anywidget-view")).toHaveAttribute("data-output-state", "ready");
  await page.evaluate(() => window.fixture.fail());
  await expect(page.locator(".pages-anywidget-view")).toHaveAttribute(
    "data-output-state",
    "failed",
  );
  await expect(page.getByText("intentional failure")).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);
  await page.evaluate(() => window.fixture.destroy());
  // Selecting a Wordgard view used to wrap/reparent its iframe, which reloads
  // the document and trips the navigation guard. The local model must survive.
  await page.evaluate(() => window.fixture.editor());
  await expect(frame.getByRole("button", { name: "count is 42" })).toBeVisible();
  let loads = 0;
  page.on("framenavigated", (f) => {
    if (f !== page.mainFrame()) loads++;
  });
  for (const width of [1200, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await frame.getByRole("button").click();
    const count = width === 1200 ? "count is 43" : "count is 44";
    for (const selected of [true, false]) {
      await page.evaluate((selected) => window.fixture.select(selected), selected);
      await expect(frame.getByRole("button")).toHaveText(count);
      await expect(page.locator(".pages-anywidget-view")).toHaveAttribute(
        "data-output-state",
        "ready",
      );
    }
  }
  // A peer selection disappears when that peer leaves the editor/window.
  // The actual collaboration decorations must preserve the frame and model.
  for (const attributes of [
    { class: "peer-selection", title: "Collaborator", style: "--peer-color: teal" },
    { class: "comment-passage", "data-comment-thread": "thread" },
    null,
  ]) {
    await page.evaluate((value) => window.fixture.highlight(value), attributes);
    await expect(frame.getByRole("button")).toHaveText("count is 44");
    const wrapper = page.locator(".wordgard-view-node");
    if (attributes)
      for (const [name, value] of Object.entries(attributes))
        if (name === "class") await expect(wrapper).toHaveClass(new RegExp(value));
        else await expect(wrapper).toHaveAttribute(name, value);
  }
  await page.evaluate(() => {
    window.fixture.select(true);
    window.fixture.focus();
  });
  await page.locator("#appearance").focus();
  await expect(frame.getByRole("button")).toHaveText("count is 44");
  await page.evaluate(() => window.fixture.focus());
  for (const readonly of [true, false]) {
    await page.evaluate((value) => window.fixture.readonly(value), readonly);
    await expect(frame.getByRole("button")).toHaveText("count is 44");
  }
  assert.equal(
    loads,
    0,
    "Selection, collaboration highlights, blur and permissions must not reload the frame",
  );
  // A former chart's reserve must not pad a short widget or a terminal error.
  const embed = page.locator(".wordgard-view-embed");
  await embed.evaluate((el) => el.style.setProperty("--pages-view-reserve", "900px"));
  await expect.poll(async () => (await embed.boundingBox()).height).toBeLessThan(300);
  await page.evaluate(() => {
    window.fixture.audio();
    window.fixture.fail();
  });
  await expect(page.locator(".pages-anywidget-view")).toHaveAttribute(
    "data-output-state",
    "failed",
  );
  await expect.poll(async () => (await embed.boundingBox()).height).toBeLessThan(300);
  // The browser owns a text selection inside the diagnostic even when the
  // containing view is an atomic node in a read-only or editable document.
  const diagnostic = embed.locator(".pages-anywidget-view > p");
  const pasteTarget = await page.evaluateHandle(() =>
    document.body.appendChild(document.createElement("textarea")),
  );
  for (const readonly of [true, false]) {
    await page.evaluate((value) => window.fixture.readonly(value), readonly);
    const word = readonly ? "intentional" : "failure";
    await diagnostic.scrollIntoViewIfNeeded();
    const point = await diagnostic.evaluate((el, word) => {
      const text = el.firstChild;
      const start = text.textContent.indexOf(word);
      const range = el.ownerDocument.createRange();
      range.setStart(text, start);
      range.setEnd(text, start + word.length);
      const box = range.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }, word);
    await page.mouse.dblclick(point.x, point.y);
    const selected = await page.evaluate(() => getSelection().toString());
    assert.equal(selected.trim(), word);
    await page.keyboard.press("ControlOrMeta+c");
    await pasteTarget.asElement().fill("");
    await pasteTarget.asElement().press("ControlOrMeta+v");
    await expect.poll(() => pasteTarget.asElement().inputValue()).toBe(selected);
  }
  await pasteTarget.evaluate((el) => el.remove());
  await page.evaluate(() => window.fixture.unavailable());
  await expect(page.locator(".pages-anywidget-view")).toHaveAttribute(
    "data-output-state",
    "unavailable",
  );
  await expect.poll(async () => (await embed.boundingBox()).height).toBeLessThan(300);

  assert.deepEqual(errors, []);
  await writeFile(
    new URL("report.json", out),
    JSON.stringify(
      {
        passed: [
          "opaque DOM/storage boundary",
          "deployment-selected iframe endpoint read from the shell",
          "WAV DataView",
          "unchanged upstream anywidget counter + CSS; local state resets on remount",
          "child composition shares one local model across two views",
          "initialize before render",
          "local model and seeking",
          "wide/narrow",
          "shared controls, margin/float sizing, tall growth/shrink and explicit scroll regions",
          "resolved light/dark/system theme updates preserve widget state",
          "forged ambient message",
          "automatic render; a new recording reaches the model without a remount",
          "code-change remount",
          "module view model: a whole file and a Parquet table change in place through change: listeners",
          "module view draws await model.get(name).parquet() with Plot: int64, string, nullable float, temporal axis; a new file redraws in the same frame; the data/ import is the same file object and its slice reads PAR1",
          "module view reads text and JSON files on request and redraws them in place after a data change",
          "a module view with no change listener is mounted again with its new data",
          "retry after a transient input failure",
          "failure recovery",
          "Wordgard node selection preserves iframe document and local model at wide/narrow widths",
          "module view resolves a Page import, a data/ file and a catalog import through the frame's import map",
        ],
        browser: engine,
        live: !!process.env.PAGES_OUTPUT_LIVE,
      },
      null,
      2,
    ),
  );
  console.log("Output smoke passed");
} catch (error) {
  const failed = browser.contexts().at(-1)?.pages()[0];
  if (failed) {
    console.error(await failed.locator("body").innerText());
    await failed.screenshot({ path: new URL("failure.png", out).pathname });
  }
  throw error;
} finally {
  await browser.close();
  await closeServers();
}
