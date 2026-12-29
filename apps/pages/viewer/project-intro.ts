// Read the Project's preview without opening a session or claiming an
// invitation. The gateway resolves the Project's content for this account.
import { isPagePreview, type BootPreviewData } from "./boot-preview.ts";
import { previewAnswer } from "./early-session.ts";
import { request, type RequestRuntimeOptions } from "./request.ts";

export type ProjectIntro = BootPreviewData & { truncated?: boolean };
/** What readProjectIntro rejects with: `retry` says whether asking again
 * can help. */
export type ProjectIntroRefusal = Error & { retry: boolean };

/** Statuses that say the account can't read the Project: asking again
 * gives the same answer. */
const FINAL_STATUSES = new Set([401, 403, 404]);

const unavailable = (message: string): ProjectIntroRefusal =>
  Object.assign(Error(message), { retry: false });

/**
 * Whether asking again can help after `error` from readProjectIntro: not
 * after a 401, 403 or 404, an answer for another account, or an answer
 * with no preview.
 */
export function introRetryable(error: unknown): boolean {
  if (error === null || typeof error !== "object") return true;
  const record = error as Record<string, unknown>;
  if (record.retry === false) return false;
  return ![record.status, record.httpStatus].some(
    (status) => typeof status === "number" && FINAL_STATUSES.has(status),
  );
}

/**
 * The preview of `projectId`'s content for `principal`, the account the
 * library lists for. Rejects with a ProjectIntroRefusal when the host
 * refuses the read, answers for another account or without a preview, the
 * request's deadline passes (request.ts), or `signal` aborts.
 */
export async function readProjectIntro(
  projectId: string,
  signal: AbortSignal,
  principal: string | null | undefined,
  runtime?: RequestRuntimeOptions,
): Promise<ProjectIntro> {
  const body = await request(
    `/api/projects/${encodeURIComponent(projectId)}/intro`,
    { signal },
    runtime,
  ).catch((error: unknown) => {
    const refusal = error instanceof Error ? error : Error(String(error));
    throw Object.assign(refusal, { retry: introRetryable(error) });
  });
  const answer = previewAnswer(body);
  if (!answer.ok || !isPagePreview(answer.preview)) throw unavailable("Project intro unavailable");
  if (!principal || answer.principal !== principal)
    throw unavailable("Project intro answered for another account");
  return answer.preview;
}
