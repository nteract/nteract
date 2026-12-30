// Small modules app.js always holds, imported by each lazy screen it opens.
//
// esbuild makes one chunk for each distinct set of entries that reach a
// module. Two shell helpers used by different screens would each ship as a
// chunk of their own, and each chunk spends one of the 100 rules a _headers
// file may hold (scripts/viewer-chunks.mjs HEADER_RULE_LIMIT). Reaching the
// same modules from every screen puts them together. It downloads nothing
// more, since app.js has loaded them already.
//
// List only modules the shell imports for its own use. main.tsx imports this
// file too, so anything else here would grow the home route's critical path;
// scripts/build.test.mjs checks that.
import "@/components/ui/button";
import "@/components/ui/notice";
import "@/components/ui/skeleton";
import "../model/comment-actor.ts";
import "../shared/agent-avatars.ts";
import "../shared/image-assets.ts";
import "../shared/machine.ts";
import "../shared/routes.ts";
import "../shared/safe-url.ts";
import "./EmptyStateArt.tsx";
import "./ListSkeleton.tsx";
import "./ProfilePicture.tsx";
import "./alerts.ts";
import "./body-search-loader.ts";
import "./card-raster.ts";
import "./comment-inbox-count.ts";
import "./figure-preview.ts";
import "./format-gate.ts";
import "./image-lifecycle.ts";
import "./no-access.ts";
import "./page-list.ts";
import "./projects.ts";
import "./request.ts";
import "./store.ts";
import "./theme.ts";
import "./thumbnail.ts";
import "./trash-core.ts";
import "./unopened-page.ts";
