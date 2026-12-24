// Values received over HTTP retain their additional fields for consumers that
// interpret them. Check the fields used by each route before exposing its type.
import type { BrowserSessionValue } from "./browser-session.ts";
import type { SharingAccessValue } from "./sharing-access.ts";

export const isResponseObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const optionalText = (value: unknown) => value === undefined || typeof value === "string";
const optionalArray = (value: unknown, matches: (item: unknown) => boolean) =>
  value === undefined || (Array.isArray(value) && value.every(matches));
const optionalFlag = (value: unknown) => value === undefined || typeof value === "boolean";

export function invalidPayload(message: string) {
  return Object.assign(new Error(message), { code: "INVALID_RESPONSE" });
}

function checked<T>(matches: (value: unknown) => value is T) {
  return (value: unknown): T => {
    if (!matches(value)) throw invalidPayload("Invalid Pages response");
    return value;
  };
}
export function publicIdentity(
  value: unknown,
): value is NonNullable<BrowserSessionValue["identity"]> {
  return (
    isResponseObject(value) &&
    typeof value.principal === "string" &&
    [value.displayName, value.driver].every(optionalText)
  );
}
export const browserSessionResponse = checked(isBrowserSession);
function isBrowserSession(value: unknown): value is BrowserSessionValue {
  if (
    !isResponseObject(value) ||
    !(value.identity === null || publicIdentity(value.identity)) ||
    !optionalFlag(value.canWrite) ||
    !optionalFlag(value.accountControls) ||
    !optionalFlag(value.hasConnectedAgent)
  )
    return false;
  const menu = value.accountMenu;
  return (
    menu === undefined ||
    (isResponseObject(menu) &&
      optionalText(menu.email) &&
      optionalText(menu.picture) &&
      optionalArray(menu.organizations, (name) => typeof name === "string"))
  );
}
function isSharingAccess(value: unknown): value is SharingAccessValue {
  if (!isResponseObject(value)) return false;
  const { access, owner } = value;
  return (
    isResponseObject(access) &&
    optionalFlag(access.canManageAccess) &&
    (access.revision === undefined || typeof access.revision === "number") &&
    (owner === undefined || (isResponseObject(owner) && optionalText(owner.principal)))
  );
}
export const sharingAccessResponse = checked(isSharingAccess);
