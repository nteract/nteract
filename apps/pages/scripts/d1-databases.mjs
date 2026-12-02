// @ts-check
// The two D1 databases the Worker binds. A local build names them in
// dist/wrangler.json (scripts/build.mjs). The release package lists their
// binding names (scripts/cloudflare-stage.mjs), and a Cloudflare operator's own
// Wrangler file binds each name to a database name and UUID.

/** Auth, catalog and quota storage, bound as DB. */
export const AUTH_D1 = Object.freeze({
  binding: "DB",
  database_name: "pages-next-auth",
  database_id: "pages-next-auth",
});

/** Usage history, kept apart from auth and catalog storage. */
export const USAGE_D1 = Object.freeze({
  binding: "PAGES_USAGE",
  database_name: "pages-usage",
  database_id: "pages-usage",
});
