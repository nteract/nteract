export function isLoopbackHost(hostname: string) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}

/**
 * Public onboarding contains no account or document data. URLs come only from
 * deployment configuration, never a request Host or forwarded header.
 */
export function pagesPublicOrigin(env: { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: string }) {
  const url = new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN);
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname)))
  )
    throw new Error("Configure the public Pages origin before serving agent instructions");
  return url.origin;
}
