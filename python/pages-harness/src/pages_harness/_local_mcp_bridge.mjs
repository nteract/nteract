#!/usr/bin/env node
// Local-only MCP adapter for an isolated nteract Pages workerd instance.
// Signs into the local development OIDC issuer as dev@localhost; tokens stay in memory.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rawOrigin = (process.env.PAGES_ORIGIN || 'http://localhost:9896').replace(/\/+$/, '');
const parsed = new URL(rawOrigin);
if (parsed.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(parsed.hostname)) {
  throw new Error(`pages_local_mcp only connects to loopback http://localhost:<port>, got ${rawOrigin}`);
}
const origin = parsed.origin;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// When installed in-tree at <repo>/python/<pkg>/src/<mod>/, four levels up is the monorepo root.
const _ancestorRoot = path.resolve(__dirname, '..', '..', '..', '..');
const monorepoRoot =
  existsSync(path.join(_ancestorRoot, 'apps', 'pages')) &&
  existsSync(path.join(_ancestorRoot, 'pyproject.toml'))
    ? _ancestorRoot
    : null;

function isValidBundle(bundle) {
  return (
    bundle &&
    typeof bundle.Client === 'function' &&
    typeof bundle.StreamableHTTPClientTransport === 'function' &&
    typeof bundle.Server === 'function' &&
    typeof bundle.StdioServerTransport === 'function'
  );
}

async function tryLoadFromRequire(req) {
  const errors = [];
  // Prefer MCP v2 (@modelcontextprotocol/client + @modelcontextprotocol/server),
  // which nteract/apps/pages ships directly; fall back to v1 @modelcontextprotocol/sdk.
  try {
    const clientPath = req.resolve('@modelcontextprotocol/client');
    const serverPath = req.resolve('@modelcontextprotocol/server');
    const stdioPath = req.resolve('@modelcontextprotocol/server/stdio');
    const [{ Client, StreamableHTTPClientTransport }, { Server }, { StdioServerTransport }] = await Promise.all([
      import(pathToFileURL(clientPath).href),
      import(pathToFileURL(serverPath).href),
      import(pathToFileURL(stdioPath).href),
    ]);
    const bundle = { mode: 'v2', Client, StreamableHTTPClientTransport, Server, StdioServerTransport, types: null };
    if (isValidBundle(bundle)) return bundle;
    errors.push('v2 package missing required Client/Server/Transport exports');
  } catch (err) {
    errors.push(`v2: ${err?.message || err}`);
  }
  try {
    const sdk = (name) => import(pathToFileURL(req.resolve(`@modelcontextprotocol/sdk/${name}.js`)).href);
    const [{ Client }, { StreamableHTTPClientTransport }, { Server }, { StdioServerTransport }, types] =
      await Promise.all([
        sdk('client/index'),
        sdk('client/streamableHttp'),
        sdk('server/index'),
        sdk('server/stdio'),
        sdk('types'),
      ]);
    const bundle = { mode: 'v1', Client, StreamableHTTPClientTransport, Server, StdioServerTransport, types };
    if (isValidBundle(bundle)) return bundle;
    errors.push('v1 sdk missing required Client/Server/Transport exports');
  } catch (err) {
    errors.push(`v1: ${err?.message || err}`);
  }
  return { _errors: errors };
}

async function loadMcpModules() {
  const explicitPkg = (process.env.PAGES_SDK_PACKAGE || '').trim();
  if (explicitPkg) {
    const resolved = path.resolve(explicitPkg);
    if (!existsSync(resolved)) {
      throw new Error(`PAGES_SDK_PACKAGE points to missing file: ${resolved}`);
    }
    const loaded = await tryLoadFromRequire(createRequire(resolved));
    if (loaded && !loaded._errors) return loaded;
    throw new Error(
      `PAGES_SDK_PACKAGE (${resolved}) did not provide valid MCP v2 or v1 modules: ${(loaded?._errors || []).join('; ')}`
    );
  }

  const home = os.homedir();
  const xdgData = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  const candidates = [];
  if (process.env.PAGES_DIST_DIR) {
    candidates.push(path.resolve(process.env.PAGES_DIST_DIR, '..', 'package.json'));
  }
  if (monorepoRoot) {
    candidates.push(
      path.join(monorepoRoot, 'apps', 'pages', 'package.json'),
      path.join(monorepoRoot, 'apps', 'mcp-app', 'package.json'),
    );
  }
  candidates.push(
    path.resolve(process.cwd(), 'apps', 'pages', 'package.json'),
    path.resolve(process.cwd(), 'apps', 'mcp-app', 'package.json'),
    path.resolve(process.cwd(), '..', 'nteract', 'apps', 'pages', 'package.json'),
    path.resolve(process.cwd(), '..', 'nteract', 'apps', 'mcp-app', 'package.json'),
    path.join(home, 'projects', 'nteract', 'apps', 'pages', 'package.json'),
    path.join(home, 'projects', 'nteract', 'apps', 'mcp-app', 'package.json'),
    path.join(home, 'Library', 'Application Support', 'nteract-pages', 'apps', 'pages', 'package.json'),
    path.join(xdgData, 'nteract-pages', 'apps', 'pages', 'package.json'),
  );

  const resolvers = [];
  const seen = new Set();
  for (const cand of candidates) {
    if (!cand) continue;
    const abs = path.resolve(cand);
    if (seen.has(abs) || !existsSync(abs)) continue;
    seen.add(abs);
    resolvers.push(createRequire(abs));
  }
  resolvers.push(createRequire(import.meta.url));

  for (const req of resolvers) {
    const loaded = await tryLoadFromRequire(req);
    if (loaded && !loaded._errors) return loaded;
  }
  throw new Error(
    'Could not locate @modelcontextprotocol/client+@modelcontextprotocol/server (v2) or ' +
    '@modelcontextprotocol/sdk (v1). Set PAGES_SDK_PACKAGE to a package.json (e.g. <nteract>/apps/pages/package.json).'
  );
}

const { mode: mcpMode, Client, StreamableHTTPClientTransport, Server, StdioServerTransport, types } =
  await loadMcpModules();
const DEFAULT_AGENT_NAME = 'Pageling';
const DEFAULT_AGENT_ICON = 'feather';
const DEFAULT_MCP_DRIVER = 'Pages MCP';
const sanitizeIdentity = (raw) => String(raw || '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 80);
const agent =
  sanitizeIdentity(process.env.PAGES_AGENT_NAME) ||
  sanitizeIdentity(process.env.PAGES_AGENT) ||
  DEFAULT_AGENT_NAME;
const agentIcon =
  process.env.PAGES_AGENT_ICON !== undefined
    ? sanitizeIdentity(process.env.PAGES_AGENT_ICON)
    : DEFAULT_AGENT_ICON;
const driver =
  sanitizeIdentity(process.env.PAGES_MCP_DRIVER) ||
  sanitizeIdentity(process.env.PAGES_DRIVER) ||
  DEFAULT_MCP_DRIVER;

async function signIn() {
  const cookies = new Map();
  let url = new URL('/api/auth/login', origin);
  for (let step = 0; step < 12; step++) {
    if (url.origin !== origin) throw new Error('Local Pages sign-in left loopback; refusing to continue.');
    const response = await fetch(url, {
      redirect: 'manual', signal: AbortSignal.timeout(30000),
      headers: { Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';')[0], at = pair.indexOf('=');
      cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) {
      if (response.status !== 200) throw new Error(`Local Pages sign-in failed: HTTP ${response.status}`);
      return [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    url = new URL(location, url);
  }
  throw new Error('Local Pages sign-in exceeded its redirect limit.');
}

const clientId = 'pages-local-e2e';
const callback = origin + '/oauth/test/callback';
async function tokenRequest(fields) {
  const response = await fetch(origin + '/oauth/token', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30000),
    body: new URLSearchParams({ client_id: clientId, resource: origin + '/mcp', ...fields }),
  });
  if (!response.ok) throw new Error(`Local Pages token exchange failed: HTTP ${response.status}`);
  const result = await response.json();
  if (!result.access_token || !result.refresh_token) throw new Error('Local Pages returned incomplete tokens.');
  return result;
}
async function authorize() {
  const cookie = await signIn();
  const verifier = randomBytes(32).toString('base64url'), state = randomUUID();
  const query = new URLSearchParams({
    client_id: clientId, redirect_uri: callback, resource: origin + '/mcp',
    response_type: 'code', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    scope: 'pages:read pages:write', state,
  });
  const consent = await fetch(origin + '/oauth/authorize?' + query, {
    headers: { Cookie: cookie }, redirect: 'manual', signal: AbortSignal.timeout(30000),
  });
  if (!consent.ok) throw new Error(`Local Pages authorization failed: HTTP ${consent.status}`);
  const html = await consent.text();
  const field = name => {
    const value = html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];
    if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid local authorization form.');
    return value;
  };
  const approved = await fetch(origin + '/oauth/authorize', {
    method: 'POST', headers: { Origin: origin, Cookie: cookie },
    body: new URLSearchParams({ consent_id: field('consent_id'), csrf_token: field('csrf_token'), decision: 'approve' }),
    redirect: 'manual', signal: AbortSignal.timeout(30000),
  });
  let location = approved.headers.get('location');
  if (!location && approved.ok) {
    const body = await approved.text();
    const m = body.match(/href="([^"]*\/oauth\/test\/callback[^"]*)"/);
    if (m) location = m[1].replace(/&amp;/g, '&');
  } else {
    await approved.body?.cancel();
  }
  if (!location) throw new Error(`Local Pages grant failed: HTTP ${approved.status}`);
  const returned = new URL(location, origin);
  if (returned.origin + returned.pathname !== callback || returned.searchParams.get('state') !== state || !returned.searchParams.get('code'))
    throw new Error('Local Pages returned an invalid authorization callback.');
  return tokenRequest({ grant_type: 'authorization_code', redirect_uri: callback, code_verifier: verifier, code: returned.searchParams.get('code') });
}

let session = { state: 'ready', tokens: await authorize() };
async function renewSession(previousTokens) {
  if (session.state === 'renewing') return session.promise;
  if (session.tokens !== previousTokens) return;
  const promise = tokenRequest({ grant_type: 'refresh_token', refresh_token: previousTokens.refresh_token }).then(
    tokens => { session = { state: 'ready', tokens }; },
    error => { session = { state: 'ready', tokens: previousTokens }; throw error; },
  );
  session = { state: 'renewing', promise };
  return promise;
}

const remote = new Client({ name: agent, version: '1.0.0' });
await remote.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), {
  fetch: async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== origin) throw new Error(`The local Pages adapter only connects to ${origin}.`);
    if (session.state === 'renewing') await session.promise;
    const tokens = session.tokens;
    const send = () => {
      const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
      headers.set('Authorization', 'Bearer ' + session.tokens.access_token);
      headers.set('Origin', origin);
      headers.set('X-Pages-Driver', driver);
      headers.set('X-Pages-Agent', agent);
      if (agentIcon) headers.set('X-Pages-Agent-Icon', agentIcon);
      return fetch(input, { ...init, headers, redirect: 'manual' });
    };
    const response = await send();
    if (response.status !== 401) return response;
    await response.body?.cancel();
    await renewSession(tokens);
    return send();
  },
}));

const supported = remote.getServerCapabilities() || {};
const capabilities = Object.fromEntries(['tools', 'resources', 'prompts'].filter(k => supported[k]).map(k => [k, {}]));
const server = new Server({ name: 'pages-mcp', version: '1.0.0' }, {
  capabilities,
  instructions: remote.getInstructions(),
});
for (const [capability, method, request, result] of [
  ['tools', 'tools/list', 'ListTools', 'ListTools'],
  ['tools', 'tools/call', 'CallTool', 'CallTool'],
  ['resources', 'resources/list', 'ListResources', 'ListResources'],
  ['resources', 'resources/read', 'ReadResource', 'ReadResource'],
  ['resources', 'resources/templates/list', 'ListResourceTemplates', 'ListResourceTemplates'],
  ['prompts', 'prompts/list', 'ListPrompts', 'ListPrompts'],
  ['prompts', 'prompts/get', 'GetPrompt', 'GetPrompt'],
]) {
  if (!capabilities[capability]) continue;
  if (mcpMode === 'v2') {
    server.setRequestHandler(method, (message) => remote.request(message, { timeout: 120000 }));
  } else {
    server.setRequestHandler(
      types[`${request}RequestSchema`],
      (message) => remote.request(message, types[`${result}ResultSchema`], { timeout: 120000 }),
    );
  }
}
server.onclose = () => {
  (async () => {
    await remote.close();
    if (session.state === 'renewing') await session.promise;
    await fetch(origin + '/oauth/revoke', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(3000),
      body: new URLSearchParams({ client_id: clientId, token: session.tokens.refresh_token }),
    });
  })().catch(() => {});
};
await server.connect(new StdioServerTransport());
