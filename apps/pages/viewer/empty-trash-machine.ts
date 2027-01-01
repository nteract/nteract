// Explicit state machine for EmptyTrashDialog (TrashView.tsx / ContainerDialog.tsx).
// First asks which live tables would go too (`checking`), so the person is told
// before confirming. Purges all trashed Pages with bounded concurrency, prevents dismissal while
// writes are in flight, distinguishes skipped/already-deleted/failed outcomes,
// and supports retrying retryable failures.

export const EMPTY_TRASH_CONCURRENCY = 4;

export type EmptyTrashPage = {
  page_id: string;
  title: string;
};

export type EmptyTrashFailure = {
  page_id: string;
  title: string;
  message: string;
  retryable: boolean;
};

type Tables = import("./trash.ts").TrashTables;

export type EmptyTrashState =
  | { name: "checking"; pages: readonly EmptyTrashPage[] }
  | { name: "confirming"; pages: readonly EmptyTrashPage[]; tables: Tables }
  | {
      name: "emptying";
      tables: Tables;
      total: number;
      pending: readonly EmptyTrashPage[];
      inFlight: readonly EmptyTrashPage[];
      deletedIds: readonly string[];
      failed: readonly EmptyTrashFailure[];
      archiveFailures: number;
      skippedCount: number;
    }
  | {
      name: "partial";
      tables: Tables;
      total: number;
      deletedIds: readonly string[];
      failed: readonly EmptyTrashFailure[];
      archiveFailures: number;
      skippedCount: number;
    }
  | {
      name: "completed";
      deletedIds: readonly string[];
      archiveFailures: number;
      skippedCount: number;
    }
  | { name: "dismissed" };

export type EmptyTrashEvent =
  | { type: "checked"; tables: Tables }
  | { type: "confirm" }
  | { type: "retryFailed" }
  | { type: "pageSucceeded"; pageId: string; archiveFailed?: boolean }
  | { type: "pageSkipped"; pageId: string }
  | { type: "pageFailed"; pageId: string; message: string; retryable?: boolean }
  | { type: "close" };

export type EmptyTrashEffect =
  | { type: "checkTables"; pageIds: readonly string[] }
  | { type: "purgePage"; pageId: string; title: string; tables: Tables }
  | { type: "syncPartial"; deletedIds: readonly string[] }
  | {
      type: "finish";
      deletedIds: readonly string[];
      archiveFailures: number;
      skippedCount: number;
    }
  | { type: "dismiss" };

export function initialEmptyTrash(pages: readonly EmptyTrashPage[]): EmptyTrashState {
  return { name: "checking", pages };
}

export function openingEffects(state: EmptyTrashState): EmptyTrashEffect[] {
  return state.name === "checking"
    ? [{ type: "checkTables", pageIds: state.pages.map(({ page_id }) => page_id) }]
    : [];
}

function startBatch({
  tables,
  pages,
  total,
  deletedIds,
  failed,
  archiveFailures,
  skippedCount,
  concurrency,
}: {
  tables: Tables;
  pages: readonly EmptyTrashPage[];
  total: number;
  deletedIds: readonly string[];
  failed: readonly EmptyTrashFailure[];
  archiveFailures: number;
  skippedCount: number;
  concurrency: number;
}): { state: EmptyTrashState; effects: EmptyTrashEffect[] } {
  const limit = Math.max(1, concurrency);
  const inFlight = pages.slice(0, limit);
  const pending = pages.slice(limit);
  return {
    state: {
      name: "emptying",
      tables,
      total,
      pending,
      inFlight,
      deletedIds,
      failed,
      archiveFailures,
      skippedCount,
    },
    effects: inFlight.map((page) => ({
      type: "purgePage",
      pageId: page.page_id,
      title: page.title,
      tables,
    })),
  };
}

export function transition(
  state: EmptyTrashState,
  event: EmptyTrashEvent,
  concurrency: number = EMPTY_TRASH_CONCURRENCY,
): { state: EmptyTrashState; effects: EmptyTrashEffect[] } {
  if (state.name === "completed" || state.name === "dismissed") {
    return { state, effects: [] };
  }

  if (event.type === "close") {
    if (state.name === "emptying") return { state, effects: [] };
    return {
      state: { name: "dismissed" },
      effects: [{ type: "dismiss" }],
    };
  }

  if (state.name === "checking") {
    if (event.type !== "checked") return { state, effects: [] };
    return {
      state: { name: "confirming", pages: state.pages, tables: event.tables },
      effects: [],
    };
  }

  if (state.name === "confirming") {
    if (event.type !== "confirm") return { state, effects: [] };
    if (state.pages.length === 0) {
      return {
        state: {
          name: "completed",
          deletedIds: [],
          archiveFailures: 0,
          skippedCount: 0,
        },
        effects: [
          {
            type: "finish",
            deletedIds: [],
            archiveFailures: 0,
            skippedCount: 0,
          },
        ],
      };
    }
    return startBatch({
      tables: state.tables,
      pages: state.pages,
      total: state.pages.length,
      deletedIds: [],
      failed: [],
      archiveFailures: 0,
      skippedCount: 0,
      concurrency,
    });
  }

  if (state.name === "partial") {
    if (event.type !== "retryFailed") return { state, effects: [] };
    const retryable: EmptyTrashPage[] = [];
    const nonRetryable: EmptyTrashFailure[] = [];
    for (const item of state.failed) {
      if (item.retryable) retryable.push({ page_id: item.page_id, title: item.title });
      else nonRetryable.push(item);
    }
    if (retryable.length === 0) return { state, effects: [] };
    return startBatch({
      tables: state.tables,
      pages: retryable,
      total: state.total,
      deletedIds: state.deletedIds,
      failed: nonRetryable,
      archiveFailures: state.archiveFailures,
      skippedCount: state.skippedCount,
      concurrency,
    });
  }

  // state.name === "emptying"
  if (
    event.type !== "pageSucceeded" &&
    event.type !== "pageSkipped" &&
    event.type !== "pageFailed"
  ) {
    return { state, effects: [] };
  }

  const active = state.inFlight.find((page) => page.page_id === event.pageId);
  if (!active) return { state, effects: [] };

  const remainingInFlight = state.inFlight.filter((page) => page.page_id !== event.pageId);
  const nextPage = state.pending[0];
  const nextPending = nextPage ? state.pending.slice(1) : state.pending;
  const nextInFlight = nextPage ? [...remainingInFlight, nextPage] : remainingInFlight;

  let deletedIds = state.deletedIds;
  let failed = state.failed;
  let archiveFailures = state.archiveFailures;
  let skippedCount = state.skippedCount;

  if (event.type === "pageSucceeded") {
    deletedIds = [...deletedIds, event.pageId];
    if (event.archiveFailed) archiveFailures += 1;
  } else if (event.type === "pageSkipped") {
    skippedCount += 1;
  } else {
    failed = [
      ...failed,
      {
        page_id: active.page_id,
        title: active.title,
        message: event.message,
        retryable: event.retryable ?? true,
      },
    ];
  }

  if (nextPending.length === 0 && nextInFlight.length === 0) {
    if (failed.length === 0) {
      return {
        state: {
          name: "completed",
          deletedIds,
          archiveFailures,
          skippedCount,
        },
        effects: [
          {
            type: "finish",
            deletedIds,
            archiveFailures,
            skippedCount,
          },
        ],
      };
    }
    return {
      state: {
        name: "partial",
        tables: state.tables,
        total: state.total,
        deletedIds,
        failed,
        archiveFailures,
        skippedCount,
      },
      effects: deletedIds.length > 0 ? [{ type: "syncPartial", deletedIds }] : [],
    };
  }

  return {
    state: {
      name: "emptying",
      tables: state.tables,
      total: state.total,
      pending: nextPending,
      inFlight: nextInFlight,
      deletedIds,
      failed,
      archiveFailures,
      skippedCount,
    },
    effects: nextPage
      ? [
          {
            type: "purgePage",
            pageId: nextPage.page_id,
            title: nextPage.title,
            tables: state.tables,
          },
        ]
      : [],
  };
}
