/** Public onboarding contains no account or document data. URLs come only from
 * deployment configuration, never a request Host or forwarded header. */
export function pagesPublicOrigin(env) {
  const url = new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN);
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw new Error("Configure the public Pages origin before serving agent instructions");
  return url.origin;
}
