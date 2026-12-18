import {
  Fragment,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Copy, MoreHorizontal, Share2, UsersRound } from "lucide-react";
import { pageMarkdown } from "../model/markdown-export.ts";
import { SharingControls } from "./SharingControls.tsx";
import { ProjectSharing } from "./ProjectSharing.tsx";
import { ActivityList, PageActivity, activitySessions, usePageActivity } from "./PageActivity.tsx";
import { initialPageMenu, pageMenuEffects, transition } from "./page-menu-machine.ts";
import "./page-menu.css";

export type ActivitySession = import("./PageActivity.tsx").ActivitySession;
export type ActivityPassage = import("./PageActivity.tsx").ActivityPassage;
export type PresenceParticipant = import("./PageActivity.tsx").PresenceParticipant;
export type PageMenuEvent = import("./page-menu-machine.ts").PageMenuEvent;
export type PageMenuEffect = import("./page-menu-machine.ts").PageMenuEffect;
export type PageMenuView = import("./page-menu-machine.ts").PageMenuView;
export type ProjectSharingProject = import("./ProjectSharing.tsx").ProjectSharingProject;
export type ProjectSharingTool = import("./ProjectSharing.tsx").ProjectSharingTool;
export type SharingControlsSession = import("./SharingControls.tsx").SharingControlsSession;
export type PageControlsSession = ActivitySession & SharingControlsSession;
/** The page menu's sections, in the order they show. */
export type PageMenuGroup = "view" | "copy" | "page" | "danger";
export type PageMenuAction = {
  key: string;
  /** The menu section the entry belongs to. A rule separates two entries in
   * a row whose groups differ. */
  group?: PageMenuGroup;
  label: string;
  /** A short fact beside the label, such as where Move to… starts from. */
  detail?: string;
  /** How a screen reader says `detail` after the label, such as "in Search
   * beta". Without it the detail is read as it is written. */
  detailLabel?: string;
  icon?: import("react").ComponentType<{
    size?: number;
    "aria-hidden"?: boolean | "true" | "false";
  }>;
  run: () => void;
  danger?: boolean;
  kbd?: string;
  attributes?: import("react").ButtonHTMLAttributes<HTMLButtonElement>;
};
/** Keep Markdown serialization in the editor bundle and run it only on click. */
export function copyMarkdownAction(
  session: import("./session.ts").PageSession,
  notify: (message: string) => void,
): PageMenuAction | null {
  if (!session.access?.canRead || session.accessDenied) return null;
  return {
    key: "copy-markdown",
    group: "copy",
    label: "Copy as Markdown",
    icon: Copy,
    async run() {
      try {
        if (!session.access?.canRead || session.accessDenied) return;
        const page = session.markdownProjection();
        if (!page) return;
        await navigator.clipboard.writeText(pageMarkdown(page));
        notify("Markdown copied");
      } catch {
        notify("Could not copy the Markdown. Try again.");
      }
    },
  };
}

/** An entry's accessible name when it has a detail: the label, then the
 * detail, apart. The row's own text would run the two together. */
const detailedName = ({ label, detail, detailLabel }: PageMenuAction) =>
  detail ? `${label}, ${detailLabel ?? detail}` : undefined;

/** The menu's entries with a separator wherever the group changes. */
function menuRows(
  actions: readonly PageMenuAction[],
  row: (action: PageMenuAction) => import("react").ReactNode,
) {
  return actions.map((action, index) => (
    <Fragment key={action.key}>
      {index > 0 && action.group !== actions[index - 1].group && (
        <div className="menu-separator" role="separator" />
      )}
      {row(action)}
    </Fragment>
  ));
}

/** Opens the phone header's surfaces from elsewhere, such as the Go to sheet. */
export type PageCommands = {
  share: () => void;
  menu: () => void;
  /** Opens the activity panel, given how many sessions are here. */
  activity: (count: number) => void;
};

const SECTION_LABELS: Record<string, string> = { copy: "Copy and export", page: "Page" };

/**
 * The page actions as a list in the phone Go to sheet, in place of its
 * search: who is here, then `actions` in their sections. Choosing a row
 * closes the sheet first, so what the action opens takes focus after the
 * sheet has returned it.
 */
export function PageActionsList({
  session,
  actions,
  onClose,
  onActivity,
}: {
  session: ActivitySession;
  actions: readonly PageMenuAction[];
  onClose: () => void;
  onActivity: (count: number) => void;
}) {
  const { count } = usePageActivity(session, false);
  const left = useRef(false);
  const leaveFor = (run: () => void) => () => {
    if (left.current) return;
    left.current = true;
    onClose();
    requestAnimationFrame(run);
  };
  return (
    <div className="go-to-more">
      {count > 0 && (
        <button type="button" className="picker-page" onClick={leaveFor(() => onActivity(count))}>
          <UsersRound size={18} aria-hidden="true" />
          <span>Here now</span>
          <span className="menu-detail">{`${count} ${count === 1 ? "session" : "sessions"}`}</span>
        </button>
      )}
      {actions.map((action, index) => {
        const Icon = action.icon;
        const starts = index === 0 || action.group !== actions[index - 1].group;
        const heading = starts && action.group ? SECTION_LABELS[action.group] : undefined;
        return (
          <Fragment key={action.key}>
            {starts &&
              (heading ? (
                <h3 className="picker-section">{heading}</h3>
              ) : (
                (index > 0 || count > 0) && <div className="menu-separator" role="separator" />
              ))}
            <button
              type="button"
              className={action.danger ? "picker-page danger" : "picker-page"}
              onClick={leaveFor(action.run)}
            >
              {Icon && <Icon size={18} aria-hidden="true" />}
              <span>{action.label}</span>
              {action.detail && <span className="menu-detail">{action.detail}</span>}
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}

export type PageControlsProps = {
  phone: boolean;
  session: PageControlsSession;
  project?: ProjectSharingProject | null;
  tool?: ProjectSharingTool;
  inheritedProject?: string | null;
  actions: readonly PageMenuAction[];
  followingKey?: string | null;
  onToggleFollow?: (participant: PresenceParticipant) => void;
  onReveal?: (passage: ActivityPassage) => void;
  activityDisclosure?: import("react").Ref<HTMLDetailsElement>;
  actionsDisclosure?: import("react").Ref<HTMLDetailsElement>;
  commands?: import("react").Ref<PageCommands>;
  children?: import("react").ReactNode;
};

/**
 * The Page's header controls. `children` is the Comments button, which both
 * layouts keep in the header.
 *
 * Desktop: activity, Share, Comments and the Document actions menu, each its
 * own control. Phone (`phone`, from MOBILE_EDITOR_QUERY): Comments and one ⋯
 * menu holding Share, activity and the same page actions.
 *
 * `actions` are the page menu entries: `{ key, label, icon, run, danger,
 * kbd, attributes }`. `kbd` and `attributes` belong to the desktop menu.
 */
export function PageControls(props: PageControlsProps) {
  return <Controls key={props.session.pageId} {...props} />;
}

/**
 * One state machine (page-menu-machine.ts) owns which surface is open, in
 * both layouts. Handlers dispatch events; effects run after each transition.
 *
 * Both layouts render one keyed list with Share first, so crossing the
 * breakpoint keeps the same SharingControls instance in place: an open
 * Share panel keeps its draft, its role and the focused field.
 */
function Controls({
  phone,
  session,
  project,
  tool,
  inheritedProject,
  actions,
  followingKey,
  onToggleFollow,
  onReveal,
  activityDisclosure,
  actionsDisclosure,
  commands,
  children,
}: PageControlsProps) {
  const [state, setState] = useState(() => initialPageMenu(phone));
  const current = useRef(state);

  const button: import("react").RefObject<HTMLButtonElement | null> = useRef(null);

  const sharePanel: import("react").RefObject<HTMLElement | null> = useRef(null);

  const shareTrigger: import("react").RefObject<HTMLButtonElement | null> = useRef(null);

  const pendingAction: import("react").RefObject<PageMenuAction | null> = useRef(null);

  const committedEffects: import("react").RefObject<PageMenuEffect[]> = useRef([]);

  const run = (effects: readonly PageMenuEffect[], domEvent?: { preventDefault(): void }) => {
    for (const effect of effects) {
      if (effect === "focusButton") button.current?.focus({ preventScroll: true });
      else if (effect === "preventDefault") domEvent?.preventDefault();
      else if (effect === "runAction") pendingAction.current?.run();
      else if (effect === "reclaimShare") sharePanel.current?.focus({ preventScroll: true });
    }
  };
  // The breakpoint is a prop, so its event applies during render, before
  // either layout paints with the other's state. The event records whether
  // the Share button held focus while it is still mounted; its effects wait
  // for the new layout's commit.
  let shown = state;
  if (state.phone !== !!phone) {
    const trigger = shareTrigger.current;

    const event: PageMenuEvent = {
      type: "breakpoint",
      phone,
      shareFocused: !!trigger && trigger === document.activeElement,
    };
    shown = transition(state, event);
    committedEffects.current = pageMenuEffects(state, shown, event);
    setState(shown);
  }
  current.current = shown;
  useLayoutEffect(() => {
    const effects = committedEffects.current;
    if (!effects.length) return;
    committedEffects.current = [];
    run(effects);
  });

  const dispatch = (event: PageMenuEvent, domEvent?: { preventDefault(): void }) => {
    const previous = current.current;
    const next = transition(previous, event);
    current.current = next;
    if (next !== previous) setState(next);
    run(pageMenuEffects(previous, next, event), domEvent);
  };
  useImperativeHandle(commands, () => ({
    share: () => dispatch({ type: "share", open: true }),
    menu: () => {
      if (current.current.view !== "menu") dispatch({ type: "toggle" });
    },
    // The activity panel opens from the ⋯ menu's Activity entry.
    activity: (count) => {
      if (count <= 0) return;
      if (current.current.view !== "menu") dispatch({ type: "toggle" });
      dispatch({ type: "choose", item: "activity", activity: count });
    },
  }));
  const projectTool = tool as ProjectSharingTool;
  const sharing = project ? (
    <ProjectSharing
      key={`project:${project.project_id}:${session.identity?.principal}:${!!session.authRequired}`}
      project={project}
      tool={projectTool}
      session={session}
      trigger={!shown.phone}
      open={shown.view === "share"}
      onOpenChange={(open) => dispatch({ type: "share", open })}
      returnFocus={button}
      panelRef={sharePanel}
      triggerRef={shareTrigger}
    />
  ) : (
    <SharingControls
      key="sharing"
      inheritedProject={inheritedProject}
      session={session}
      trigger={!shown.phone}
      open={shown.view === "share"}
      onOpenChange={(open) => dispatch({ type: "share", open })}
      returnFocus={button}
      panelRef={sharePanel}
      triggerRef={shareTrigger}
    />
  );
  const comments = <Fragment key="comments">{children}</Fragment>;
  if (shown.phone)
    return [
      sharing,
      comments,
      <PageMenu
        key="menu"
        session={session}
        actions={actions}
        followingKey={followingKey}
        onToggleFollow={onToggleFollow}
        onReveal={onReveal}
        view={shown.view}
        dispatch={dispatch}
        button={button}
        pendingAction={pendingAction}
      />,
    ];
  return [
    <PageActivity
      key="activity"
      session={session}
      disclosure={activityDisclosure}
      followingKey={followingKey}
      onToggleFollow={onToggleFollow}
      onReveal={onReveal}
    />,
    sharing,
    comments,
    <details key="actions" className="document-actions" ref={actionsDisclosure}>
      <summary className="icon-button" aria-label="Document actions" title="Document actions">
        <MoreHorizontal size={20} aria-hidden="true" />
      </summary>
      <div className="menu-popover">
        {menuRows(actions, (action) => {
          const { label, detail, icon: Icon, kbd, danger, attributes, run } = action;
          return (
            <button
              className={danger ? "danger" : undefined}
              aria-label={detailedName(action)}
              {...attributes}
              onClick={run}
            >
              {Icon && <Icon size={16} aria-hidden="true" />}
              {label}
              {detail && <span className="menu-detail">{detail}</span>}
              {kbd && <kbd>{kbd}</kbd>}
            </button>
          );
        })}
      </div>
    </details>,
  ];
}

/**
 * The phone header's ⋯ button, its menu and the activity panel. The menu and
 * the panel close on Escape (focus returns to ⋯), on a tap outside, and when
 * focus moves outside the control; Tab leaves the menu. Menu items are not
 * Tab stops: arrow keys, Home and End move between them. A dot on ⋯ stands in
 * for the desktop activity count while anyone is here.
 */
function PageMenu({
  session,
  actions,
  followingKey,
  onToggleFollow,
  onReveal,
  view,
  dispatch,
  button,
  pendingAction,
}: {
  session: ActivitySession;
  actions: readonly PageMenuAction[];
  followingKey?: string | null;
  onToggleFollow?: (participant: PresenceParticipant) => void;
  onReveal?: (passage: ActivityPassage) => void;
  view: PageMenuView;
  dispatch: (event: PageMenuEvent, domEvent?: { preventDefault(): void }) => void;
  button: import("react").RefObject<HTMLButtonElement | null>;
  pendingAction: import("react").RefObject<PageMenuAction | null>;
}) {
  const activity = usePageActivity(session, view === "activity");
  const { count } = activity;

  const root: import("react").RefObject<HTMLDivElement | null> = useRef(null);

  const menu: import("react").RefObject<HTMLDivElement | null> = useRef(null);

  const panel: import("react").RefObject<HTMLDivElement | null> = useRef(null);
  const send = useRef(dispatch);
  send.current = dispatch;
  const menuId = useId(),
    countId = useId();
  useEffect(() => {
    if (!count) send.current({ type: "activityExpired" });
  }, [count]);
  useEffect(() => {
    if (view !== "menu" && view !== "activity") return;
    const surface = view === "menu" ? menu : panel;

    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!surface.current?.contains(target) && !button.current?.contains(target))
        send.current({ type: "outside" });
    };

    const away = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (!root.current?.contains(target)) send.current({ type: "focusAway" });
    };

    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      send.current({ type: "escape" });
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", away, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", away, true);
      document.removeEventListener("keydown", escape);
    };
  }, [view, button]);
  // Opening moves focus into the surface.
  useEffect(() => {
    if (view === "menu") {
      const first = (menu.current?.querySelector('[role="menuitem"]:not(:disabled)') ??
        null) as HTMLElement | null;
      first?.focus();
    } else if (view === "activity") panel.current?.focus({ preventScroll: true });
  }, [view]);

  const choose = (item: "share" | "activity" | "action", action?: PageMenuAction) => {
    pendingAction.current = action ?? null;
    dispatch({ type: "choose", item, activity: count });
    pendingAction.current = null;
  };

  const keyDown = (event: import("react").KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      dispatch({ type: "tab", shift: event.shiftKey }, event);
      return;
    }
    if (!menu.current) return;
    const items = [
      ...menu.current.querySelectorAll('[role="menuitem"]:not(:disabled)'),
    ] as HTMLElement[];
    const active = document.activeElement as HTMLElement | null;
    const index = active ? items.indexOf(active) : -1;

    const targets: Record<string, HTMLElement | undefined> = {
      ArrowDown: items[(index + 1) % items.length],
      ArrowUp: items[(index - 1 + items.length) % items.length],
      Home: items[0],
      End: items.at(-1),
    };
    const next = targets[event.key];
    if (!next) return;
    event.preventDefault();
    next.focus();
  };
  return (
    <div className="page-menu" ref={root}>
      <button
        ref={button}
        type="button"
        className="icon-button page-menu-button"
        aria-label="More page actions"
        aria-describedby={count ? countId : undefined}
        title="More page actions"
        aria-haspopup="menu"
        aria-expanded={view === "menu"}
        aria-controls={view === "menu" ? menuId : undefined}
        onClick={() => dispatch({ type: "toggle" })}
      >
        <MoreHorizontal size={20} aria-hidden="true" />
        {count > 0 && (
          <>
            <span className="page-menu-indicator" aria-hidden="true" />
            <span id={countId} className="sr-only">
              {activitySessions(count)}
            </span>
          </>
        )}
      </button>
      {view === "menu" && (
        <div
          ref={menu}
          id={menuId}
          className="page-menu-list"
          role="menu"
          aria-label="More page actions"
          onKeyDown={keyDown}
        >
          <button type="button" role="menuitem" tabIndex={-1} onClick={() => choose("share")}>
            <Share2 size={18} aria-hidden="true" />
            <span>Share</span>
          </button>
          {count > 0 && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              aria-label={`Activity, ${activitySessions(count)}`}
              onClick={() => choose("activity")}
            >
              <UsersRound size={18} aria-hidden="true" />
              <span>Activity</span>
              <span className="page-menu-count" aria-hidden="true">
                {count}
              </span>
            </button>
          )}
          {actions.length > 0 && <div className="menu-separator" role="separator" />}
          {menuRows(actions, (action) => {
            const Icon = action.icon;
            return (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className={action.danger ? "danger" : undefined}
                aria-label={detailedName(action)}
                onClick={() => choose("action", action)}
              >
                {Icon && <Icon size={18} aria-hidden="true" />}
                <span>{action.label}</span>
                {action.detail && <span className="menu-detail">{action.detail}</span>}
              </button>
            );
          })}
        </div>
      )}
      {view === "activity" && (
        <div
          ref={panel}
          className="activity-popover"
          role="dialog"
          aria-label="Page activity"
          tabIndex={-1}
        >
          <ActivityList
            {...activity}
            followingKey={followingKey}
            onToggleFollow={onToggleFollow}
            onReveal={onReveal}
          />
        </div>
      )}
    </div>
  );
}
