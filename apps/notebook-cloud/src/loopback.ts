import {
  isLoopbackHostHeader,
  isLoopbackHostname,
  trustsLoopbackRequestHeaders,
} from "@nteract/identity";

export { isLoopbackHostname, trustsLoopbackRequestHeaders };

export function isLoopbackWorkerRequest(
  request: Request,
  url = new URL(request.url),
  options: { trustHeaders?: boolean } = {},
): boolean {
  return (
    isLoopbackHostname(url.hostname) ||
    (options.trustHeaders === true &&
      (isLoopbackHostHeader(request.headers.get("Host")) ||
        isLoopbackHostname(request.headers.get("CF-Connecting-IP") ?? "")))
  );
}
