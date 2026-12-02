// The two D1 databases the Worker binds. A local build names them in
// dist/wrangler.json (scripts/build.mjs); a Cloudflare stage keeps the
// bindings and takes each database's name and UUID from its profile
// (scripts/cloudflare-stage.mjs).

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
