import type { ScheduledController } from "@cloudflare/workers-types";
import type { Env } from "./types.d.ts";
import { handle_fetch, handle_scheduled } from "./wasm.ts";

export default {
  fetch(request: Request, _env: Env): Response {
    const url = new URL(request.url);
    const result = handle_fetch(request.method, url.pathname);
    try {
      return new Response(result.body, {
        status: result.status,
        headers: {
          "content-type": result.contentType,
        },
      });
    } finally {
      result.free();
    }
  },

  scheduled(controller: ScheduledController, _env: Env): void {
    handle_scheduled(controller.cron);
  },
};
