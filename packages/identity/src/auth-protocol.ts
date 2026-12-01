export const BEARER_AUTH_TOKEN_PROTOCOL_PREFIX = "nteract-bearer.";
export const DEV_AUTH_TOKEN_HEADER = "x-notebook-cloud-dev-token";
export const DEV_AUTH_TOKEN_PROTOCOL_PREFIX = "nteract-dev-token.";
export const NOTEBOOK_CLOUD_WEBSOCKET_PROTOCOL = "nteract.v4";

export function encodePrincipalComponent(value: string): string {
  return encodeURIComponent(value);
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

export function trustsLoopbackRequestHeaders(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function isLoopbackHostHeader(value: string | null): boolean {
  if (!value) {
    return false;
  }
  const trimmed = value.trim();
  const bracketedIpv6 = trimmed.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketedIpv6) {
    return isLoopbackHostname(bracketedIpv6[1] ?? "");
  }
  return isLoopbackHostname(trimmed.replace(/:\d+$/, ""));
}
