// Fills a local Pages server with demo data: `pnpm run seed` while
// `pnpm run dev` is up. It signs in to the local OIDC issuer as its dev
// users (packages/local-oidc LOCAL_DEV_USERS) and works through /api/tools
// as each of them, so the data is what those accounts would have made.
//
//   pnpm run seed                    every scenario, for dev@localhost
//   pnpm run seed -- shared          one scenario
//   pnpm run seed -- --for alice@localhost
//   pnpm run seed -- --origin http://localhost:9912
//
// The origin defaults to http://localhost:$PAGES_PORT (9894). Only a
// loopback origin is accepted: the script signs in through the dev issuer,
// which no deployment mounts. A second run makes nothing twice: each write
// carries a nonce fixed by the scenario, and a Page a person already owns
// under a title is left as it is.
import { request, type APIRequestContext } from "@playwright/test";
import { LOCAL_DEV_USERS } from "@nteract/local-oidc";
import { SCENARIOS, type DemoPage } from "./seed-demo-data.ts";

type Answer = { status: number; body: any };

/** A signed-in session for one dev user, calling /api/tools as them. */
export type DemoAccount = {
  email: string;
  principal: string;
  tool: (operation: string, args?: Record<string, unknown>) => Promise<Answer>;
};

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function parse(argv: readonly string[]) {
  const options = {
    origin: `http://localhost:${process.env.PAGES_PORT || 9894}`,
    viewer: LOCAL_DEV_USERS[0].email,
    scenarios: [] as string[],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--origin") options.origin = argv[(index += 1)] ?? "";
    else if (arg === "--for") options.viewer = argv[(index += 1)] ?? "";
    else if (arg === "--") continue;
    else if (arg.startsWith("-")) throw new Error(`Unknown option ${arg}`);
    else options.scenarios.push(arg);
  }
  const url = new URL(options.origin);
  if (!LOOPBACK.has(url.hostname))
    throw new Error(`${options.origin} is not a local server. Seeding works on loopback only.`);
  options.origin = url.origin;
  const known = Object.keys(SCENARIOS);
  for (const name of options.scenarios)
    if (!known.includes(name))
      throw new Error(`Unknown scenario "${name}". Scenarios: ${known.join(", ")}`);
  if (!options.scenarios.length) options.scenarios = known;
  if (!LOCAL_DEV_USERS.some((user) => user.email === options.viewer))
    throw new Error(
      `${options.viewer} is not a local account. Accounts: ${LOCAL_DEV_USERS.map((user) => user.email).join(", ")}`,
    );
  return options;
}

/** Sign in as `email` through the dev issuer, without a browser. */
async function signIn(
  origin: string,
  email: string,
): Promise<DemoAccount & { close(): Promise<void> }> {
  const context: APIRequestContext = await request.newContext({
    baseURL: origin,
    extraHTTPHeaders: { Origin: origin },
  });
  const begin = await context.get("/api/auth/login", { maxRedirects: 0 });
  if (begin.status() !== 302)
    throw new Error(
      `${origin} did not start a sign-in (HTTP ${begin.status()}). Is \`pnpm run dev\` up?`,
    );
  const authorize = new URL(begin.headers().location);
  if (!authorize.pathname.startsWith("/dev/oidc/"))
    throw new Error(`${origin} signs in with ${authorize.origin}, not the local issuer.`);
  authorize.searchParams.set("login_hint", email);
  const landed = await context.get(authorize.href);
  if (!landed.ok()) throw new Error(`Sign-in as ${email} failed (HTTP ${landed.status()}).`);
  const tool = async (operation: string, args: Record<string, unknown> = {}): Promise<Answer> => {
    // A cell that was asleep answers 503 with a retry time while it wakes.
    for (let attempt = 0; ; attempt += 1) {
      const response = await context.post("/api/tools", { data: { operation, arguments: args } });
      const body = await response.json().catch(() => null);
      if (response.status() !== 503 || attempt === 8) return { status: response.status(), body };
      await new Promise((done) => setTimeout(done, Math.min(250 * 2 ** attempt, 4000)));
    }
  };
  const listed = await tool("list_pages", { limit: 1 });
  if (listed.status !== 200 || typeof listed.body?.principal !== "string")
    throw new Error(`${email} could not list Pages: ${JSON.stringify(listed.body)}`);
  return { email, principal: listed.body.principal, tool, close: () => context.dispose() };
}

/** The titles of the Pages `account` owns, read to the end of the list. */
async function ownedTitles(account: DemoAccount): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  let cursor: string | null = null;
  do {
    const listed: Answer = await account.tool("list_pages", {
      access: "owned",
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    if (listed.status !== 200) throw new Error(`list_pages: ${JSON.stringify(listed.body)}`);
    for (const page of listed.body.pages ?? []) titles.set(page.title, page.page_id);
    cursor = listed.body.next_cursor ?? null;
  } while (cursor);
  return titles;
}

/**
 * Make `page` for `owner` and share it with `viewer` in its role. Returns
 * whether the Page is new.
 */
async function sharePage(
  scenario: string,
  owner: DemoAccount,
  viewer: DemoAccount,
  page: DemoPage,
  existing: Map<string, string>,
): Promise<boolean> {
  const key = `seed:${scenario}:${owner.email}:${page.title}`;
  // A nonce is at most 128 characters; the suffix is what tells two apart.
  const nonce = (suffix = "") => key.slice(0, 128 - suffix.length) + suffix;
  let pageId = existing.get(page.title);
  const made = !pageId;
  let access: Answer | undefined;
  // A nonce replays its first receipt for good. When the Page it made is in
  // Trash the receipt still names it: restore it. When that Page is gone, or
  // the scenario's text changed since, the nonce is spent: use the next one.
  for (let attempt = 1; !access; attempt += 1) {
    if (!pageId) {
      const created = await owner.tool("create_page", {
        title: page.title,
        markdown: page.markdown,
        nonce: nonce(attempt > 1 ? `:${attempt}` : ""),
      });
      if (created.status === 409 && created.body?.code === "nonce_conflict" && attempt < 20)
        continue;
      if (created.status !== 200)
        throw new Error(`${owner.email} create "${page.title}": ${JSON.stringify(created.body)}`);
      pageId = created.body.page_id as string;
    }
    const read = await owner.tool("get_page_access", { page_id: pageId });
    if ((read.status === 404 || read.status === 410) && made && attempt < 20) {
      pageId = undefined;
      continue;
    }
    if (read.status !== 200)
      throw new Error(`${owner.email} access "${page.title}": ${JSON.stringify(read.body)}`);
    if (read.body.access?.trashed ?? read.body.trashed) {
      const restored = await owner.tool("restore_page", {
        page_id: pageId,
        nonce: `seed-restore:${pageId}:${Date.now()}`,
      });
      if (restored.status !== 200)
        throw new Error(`${owner.email} restore "${page.title}": ${JSON.stringify(restored.body)}`);
      attempt -= 1;
      continue;
    }
    access = read;
  }
  const members: any[] = Array.isArray(access.body.members)
    ? access.body.members
    : Object.entries(access.body.members ?? {}).map(([principal, member]) => ({
        principal,
        ...(member as object),
      }));
  if (members.some((member) => member.principal === viewer.principal && member.role === page.role))
    return made;
  const revision = access.body.access?.revision ?? 0;
  const granted = await owner.tool("manage_page_access", {
    page_id: pageId,
    action: "set_role",
    principal: viewer.principal,
    role: page.role,
    expected_revision: revision,
    // The role and the revision are part of the request, so they are part
    // of its nonce: a changed role is a new request.
    nonce: nonce(`:share:${viewer.email}:${page.role}:${revision}`),
  });
  if (granted.status !== 200)
    throw new Error(`${owner.email} share "${page.title}": ${JSON.stringify(granted.body)}`);
  return made;
}

async function main() {
  const options = parse(process.argv.slice(2));
  const viewer = await signIn(options.origin, options.viewer);
  try {
    for (const name of options.scenarios) {
      const scenario = SCENARIOS[name];
      console.log(`${name}: ${scenario.summary}`);
      for (const person of scenario.people) {
        if (person.email === viewer.email) continue;
        const owner = await signIn(options.origin, person.email);
        try {
          const existing = await ownedTitles(owner);
          let made = 0;
          for (const page of person.pages)
            if (await sharePage(name, owner, viewer, page, existing)) made += 1;
          console.log(
            `  ${person.email}: ${person.pages.length} shared with ${viewer.email}, ${made} new`,
          );
        } finally {
          await owner.close();
        }
      }
      console.log(`  Look: ${options.origin}${scenario.path}`);
    }
    console.log(
      `Sign in as someone else: ${options.origin}/dev/oidc/accounts?next=${encodeURIComponent("/api/auth/login")}`,
    );
  } finally {
    await viewer.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
