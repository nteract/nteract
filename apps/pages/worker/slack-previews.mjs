// @ts-check
import { readPageRoute } from "../shared/routes.mjs";
// Optional, single-workspace Slack app. This adapter only consumes the public
// publication envelope. Slack identity is never a Pages credential. Until an
// account-linking flow exists, the flexpane shows that same public snapshot;
// opening the Page uses Pages' normal access checks.
import { HttpError } from "./auth.mjs";
import { BodyTooLargeError, readBoundedText } from "./http-safety.mjs";
import { readPublishedPreview, previewImageUrl, previewDescription } from "./published-preview.mjs";
import { validPageId } from "./registration.mjs";
import { PRODUCT_NAME } from "../shared/product.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesEnv} PagesEnv
 * @typedef {import("./published-preview.mjs").PublishedPreviewPublic} PublishedPreviewPublic
 */

/**
 * @param {string} origin
 * @param {string} pageId
 * @param {PublishedPreviewPublic | null | undefined} preview
 * @param {string} [sharedUrl]
 */
export function slackPreviewEntity(origin, pageId, preview, sharedUrl = `${origin}/p/${pageId}`) {
  return {
    app_unfurl_url: sharedUrl,
    url: `${origin}/p/${pageId}`,
    external_ref: { id: pageId, type: "pages.page" },
    entity_type: "slack#/entities/content_item",
    entity_payload: {
      attributes: {
        title: { text: preview?.title ?? PRODUCT_NAME },
        display_type: "Page",
        ...(preview && {
          metadata_last_modified: Math.floor(Date.parse(preview.published_at) / 1000),
          full_size_preview: {
            is_supported: true,
            preview_url: previewImageUrl(origin, pageId, preview.revision),
            mime_type: preview.mime_type,
          },
        }),
      },
      fields: {
        description: {
          value: previewDescription(preview),
        },
        ...(preview && {
          preview: {
            type: "slack#/types/image",
            alt_text: preview.title,
            image_url: previewImageUrl(origin, pageId, preview.revision),
          },
        }),
      },
      display_order: preview ? ["preview", "description"] : ["description"],
    },
  };
}

/**
 * @param {unknown} value
 * @param {string} origin
 * @returns {string | null}
 */
export function slackPageId(value, origin) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    const route = readPageRoute(url.href);
    return url.origin === origin &&
      !url.username &&
      !url.password &&
      url.pathname.startsWith("/p/") &&
      route.kind === "page" &&
      validPageId(route.pageId)
      ? route.pageId
      : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} raw
 * @param {string | null | undefined} timestamp
 * @param {string | null | undefined} signature
 * @param {string} secret
 * @param {number} [now]
 * @returns {Promise<boolean>}
 */
export async function verifySlackSignature(raw, timestamp, signature, secret, now = Date.now()) {
  if (
    !timestamp ||
    !/^\d{10}$/.test(timestamp) ||
    Math.abs(now / 1000 - Number(timestamp)) > 300 ||
    !signature ||
    !/^v0=[a-f0-9]{64}$/.test(signature)
  )
    return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const hexPairs = signature.slice(3).match(/../g) ?? [];
  const bytes = Uint8Array.from(hexPairs, (hex) => parseInt(hex, 16));
  return crypto.subtle.verify("HMAC", key, bytes, encoder.encode(`v0:${timestamp}:${raw}`));
}

/**
 * @param {Request} request
 * @returns {Promise<string>}
 */
async function bodyText(request) {
  if (!request.body) throw new HttpError(400, "Request body required");
  try {
    return await readBoundedText(request.body, 256 * 1024);
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw new HttpError(413, "Request too large");
    throw error;
  }
}

/** No fire-and-forget acknowledgement: Slack retries a failed/timed-out
 * request. Both methods replace an existing preview, rather than post a new
 * message, so duplicate deliveries don't create messages.
 * @param {Request} request
 * @param {PagesEnv} env
 * @param {{ send?: typeof fetch }} [options]
 * @returns {Promise<Response>}
 */
export async function handleSlackPreview(request, env, { send = fetch } = {}) {
  const signingSecret =
    typeof env.PAGES_SLACK_SIGNING_SECRET === "string" ? env.PAGES_SLACK_SIGNING_SECRET : "";
  const botToken = typeof env.PAGES_SLACK_BOT_TOKEN === "string" ? env.PAGES_SLACK_BOT_TOKEN : "";
  const teamId = typeof env.PAGES_SLACK_TEAM_ID === "string" ? env.PAGES_SLACK_TEAM_ID : "";
  if (!signingSecret || !botToken || !teamId) return new Response(null, { status: 404 });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  const raw = await bodyText(request);
  if (
    !(await verifySlackSignature(
      raw,
      request.headers.get("x-slack-request-timestamp"),
      request.headers.get("x-slack-signature"),
      signingSecret,
    ))
  )
    throw new HttpError(401, "Invalid Slack signature");
  /** @type {Record<string, unknown>} */
  let body;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    body = /** @type {Record<string, unknown>} */ (parsed);
  } catch {
    throw new HttpError(400, "Invalid Slack event");
  }
  if (body.type === "url_verification" && typeof body.challenge === "string")
    return Response.json({ challenge: body.challenge });
  if (body.team_id !== teamId) throw new HttpError(403, "Slack workspace not configured");
  if (body.type !== "event_callback") return Response.json({ ok: true });
  const event =
    body.event && typeof body.event === "object"
      ? /** @type {Record<string, unknown>} */ (body.event)
      : null;
  const publicOrigin =
    typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string" ? env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN : "";
  const origin = new URL(publicOrigin).origin;
  /**
   * @param {string} method
   * @param {Record<string, unknown>} args
   */
  const present = async (method, args) => {
    const response = await send(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${botToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(1000),
    });
    const payload = /** @type {{ ok?: unknown }} */ (await response.json());
    if (!response.ok || !payload.ok) throw new HttpError(503, "Slack preview delivery failed");
  };
  if (event?.type === "link_shared") {
    const links = Array.isArray(event.links) ? event.links : [];
    const entities = (
      await Promise.all(
        links.slice(0, 5).map(async (link) => {
          const url =
            link && typeof link === "object" ? /** @type {{ url?: unknown }} */ (link).url : null;
          const id = slackPageId(url, origin);
          return id && typeof url === "string"
            ? slackPreviewEntity(origin, id, await readPublishedPreview(env, id, 750), url)
            : null;
        }),
      )
    ).filter(Boolean);
    if (entities.length) {
      const source = typeof event.source === "string" ? event.source : "";
      const target =
        event.unfurl_id && ["composer", "conversations_history"].includes(source)
          ? { unfurl_id: event.unfurl_id, source }
          : { channel: event.channel, ts: event.message_ts };
      await present("chat.unfurl", { ...target, metadata: { entities } });
    }
  } else if (event?.type === "entity_details_requested") {
    const id = slackPageId(event.entity_url, origin);
    if (id && typeof event.trigger_id === "string") {
      const entity = slackPreviewEntity(origin, id, await readPublishedPreview(env, id, 750));
      const { app_unfurl_url: _url, ...metadata } = entity;
      await present("entity.presentDetails", { trigger_id: event.trigger_id, metadata });
    }
  }
  return Response.json({ ok: true });
}
