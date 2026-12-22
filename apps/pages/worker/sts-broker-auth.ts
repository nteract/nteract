// The caller proof Pages attaches to its `STS` SecretsBroker RPCs once the
// deployment holds `STS_BROKER_CALLER_HMAC_KEY`. STS checks it against the
// key it keeps for the binding's `props.caller`, so a stolen binding name
// alone cannot read the bundle or mint tokens. Without the key (or with an
// empty one) every RPC keeps its single argument, exactly as before.

/** The workload name the Pages binding declares as `props.caller`. */
export const BROKER_CALLER = "pages-dev";
/** The STS environment the Pages binding reaches. */
export const BROKER_ENVIRONMENT = "production";

const BUCKET_MS = 30_000;
const KEY_RE = /^\S+$/;
const encoder = new TextEncoder();

export type BrokerMethod = "getBundle" | "mintTokens";

/** The provisioned caller key, or undefined while the deployment has none. */
export function brokerProofKey(env: object): string | undefined {
  const key: unknown = Reflect.get(env, "STS_BROKER_CALLER_HMAC_KEY");
  if (key === undefined || key === "") return undefined;
  // A malformed key throws: sending no proof would run the call
  // unauthenticated exactly when the operator believes it is authenticated.
  if (typeof key !== "string" || key.length < 32 || key.length > 512 || !KEY_RE.test(key)) {
    throw new Error("STS_BROKER_CALLER_HMAC_KEY is malformed");
  }
  return key;
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** `v2.` + unpadded base64url HMAC-SHA384 over
 * `v2\nSecretsBroker\n<method>\n<environment>\n<caller>\n<bucket>`. */
export async function brokerCallerProof(
  key: string,
  method: BrokerMethod,
  nowMs: number = Date.now(),
): Promise<string> {
  const bucket = Math.floor(nowMs / BUCKET_MS);
  const message = `v2\nSecretsBroker\n${method}\n${BROKER_ENVIRONMENT}\n${BROKER_CALLER}\n${bucket}`;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-384" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message));
  return `v2.${base64url(new Uint8Array(mac))}`;
}

type MintRequest = { tokens: Array<{ audience: string; scope: string }> };

/** `env.STS` for `mintServiceToken`: the binding itself without a key, else a
 * mint entrypoint that appends a fresh proof to each call. A malformed key
 * rejects the mint, which then fails as `KiloUnavailable`. */
export function brokerMintBinding(env: object): unknown {
  const binding: unknown = Reflect.get(env, "STS");
  if ((typeof binding !== "object" && typeof binding !== "function") || binding === null) {
    return binding;
  }
  const mintTokens: unknown = Reflect.get(binding, "mintTokens");
  const configured: unknown = Reflect.get(env, "STS_BROKER_CALLER_HMAC_KEY");
  if (typeof mintTokens !== "function" || configured === undefined || configured === "") {
    return binding;
  }
  return {
    mintTokens: async (request: MintRequest) => {
      const key = brokerProofKey(env);
      if (key === undefined) return Reflect.apply(mintTokens, binding, [request]);
      const proof = await brokerCallerProof(key, "mintTokens");
      return Reflect.apply(mintTokens, binding, [request, proof]);
    },
  };
}
