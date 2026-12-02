// @ts-check
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { MoreHorizontal, Share2, UsersRound } from "lucide-react";
import { SharingControls } from "./SharingControls.jsx";
import { ProjectSharing } from "./ProjectSharing.jsx";
import { ActivityList, PageActivity, activitySessions, usePageActivity } from "./PageActivity.jsx";
import { initialPageMenu, pageMenuEffects, transition } from "./page-menu-machine.mjs";

/**
 * @typedef {import("./PageActivity.jsx").ActivitySession} ActivitySession
 * @typedef {import("./PageActivity.jsx").ActivityPassage} ActivityPassage
 * @typedef {import("./page-menu-machine.mjs").PageMenuEvent} PageMenuEvent
 * @typedef {import("./page-menu-machine.mjs").PageMenuEffect} PageMenuEffect
 * @typedef {import("./page-menu-machine.mjs").PageMenuView} PageMenuView
 * @typedef {import("./ProjectSharing.jsx").ProjectSharingProject} ProjectSharingProject
 * @typedef {import("./ProjectSharing.jsx").ProjectSharingTool} ProjectSharingTool
 * @typedef {import("./SharingControls.jsx").SharingControlsSession} SharingControlsSession
 * @typedef {ActivitySession & SharingControlsSession} PageControlsSession
 * @typedef {{
 *   key: string;
 *   label: string;
 *   icon?: import("react").ComponentType<{ size?: number; "aria-hidden"?: boolean | "true" | "false" }>;
 *   run: () => void;
 *   danger?: boolean;
 *   kbd?: string;
 *   attributes?: import("react").ButtonHTMLAttributes<HTMLButtonElement>;
 * }} PageMenuAction
 * @typedef {{
 *   phone: boolean;
 *   session: PageControlsSession;
 *   project?: ProjectSharingProject | null;
 *   tool?: ProjectSharingTool;
 *   inheritedProject?: string | null;
 *   actions: readonly PageMenuAction[];
 *   onReveal?: (passage: ActivityPassage) => void;
 *   activityDisclosure?: import("react").Ref<HTMLDetailsElement>;
 *   actionsDisclosure?: import("react").Ref<HTMLDetailsElement>;
 *   children?: import("react").ReactNode;
 * }} PageControlsProps
 */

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
 * @param {PageControlsProps} props
 */
export function PageControls(props) {
  return <Controls key={props.session.pageId} {...props} />;
}

/**
 * One state machine (page-menu-machine.mjs) owns which surface is open, in
 * both layouts. Handlers dispatch events; effects run after each transition.
 *
 * Both layouts render one keyed list with Share first, so crossing the
 * breakpoint keeps the same SharingControls instance in place: an open
 * Share panel keeps its draft, its role and the focused field.
 * @param {PageControlsProps} props
 */
function Controls({
  phone,
  session,
  project,
  tool,
  inheritedProject,
  actions,
  onReveal,
  activityDisclosure,
  actionsDisclosure,
  children,
}) {
  const [state, setState] = useState(() => initialPageMenu(phone));
  const current = useRef(state);
  /** @type {import("react").RefObject<HTMLButtonElement | null>} */
  const button = useRef(null);
  /** @type {import("react").RefObject<HTMLElement | null>} */
  const sharePanel = useRef(null);
  /** @type {import("react").RefObject<HTMLButtonElement | null>} */
  const shareTrigger = useRef(null);
  /** @type {import("react").RefObject<PageMenuAction | null>} */
  const pendingAction = useRef(null);
  /** @type {import("react").RefObject<PageMenuEffect[]>} */
  const committedEffects = useRef([]);
  /**
   * @param {readonly PageMenuEffect[]} effects
   * @param {{ preventDefault(): void }} [domEvent]
   */
  const run = (effects, domEvent) => {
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
    /** @type {PageMenuEvent} */
    const event = {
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
  /**
   * @param {PageMenuEvent} event
   * @param {{ preventDefault(): void }} [domEvent]
   */
  const dispatch = (event, domEvent) => {
    const previous = current.current;
    const next = transition(previous, event);
    current.current = next;
    if (next !== previous) setState(next);
    run(pageMenuEffects(previous, next, event), domEvent);
  };
  const projectTool = /** @type {ProjectSharingTool} */ (tool);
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
      onReveal={onReveal}
    />,
    sharing,
    comments,
    <details key="actions" className="document-actions" ref={actionsDisclosure}>
      <summary className="icon-button" aria-label="Document actions" title="Document actions">
        <MoreHorizontal size={20} aria-hidden="true" />
      </summary>
      <div className="menu-popover">
        {actions.map(({ key, label, icon: Icon, kbd, danger, attributes, run }) => (
          <button key={key} className={danger ? "danger" : undefined} {...attributes} onClick={run}>
            {Icon && <Icon size={16} aria-hidden="true" />}
            {label}
            {kbd && <kbd>{kbd}</kbd>}
          </button>
        ))}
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
 * @param {{
 *   session: ActivitySession;
 *   actions: readonly PageMenuAction[];
 *   onReveal?: (passage: ActivityPassage) => void;
 *   view: PageMenuView;
 *   dispatch: (event: PageMenuEvent, domEvent?: { preventDefault(): void }) => void;
 *   button: import("react").RefObject<HTMLButtonElement | null>;
 *   pendingAction: import("react").RefObject<PageMenuAction | null>;
 * }} props
 */
function PageMenu({ session, actions, onReveal, view, dispatch, button, pendingAction }) {
  const activity = usePageActivity(session, view === "activity");
  const { count } = activity;
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const root = useRef(null);
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const menu = useRef(null);
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const panel = useRef(null);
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
    /** @param {PointerEvent} event */
    const outside = (event) => {
      const target = /** @type {Node | null} */ (event.target);
      if (!surface.current?.contains(target) && !button.current?.contains(target))
        send.current({ type: "outside" });
    };
    /** @param {FocusEvent} event */
    const away = (event) => {
      const target = /** @type {Node | null} */ (event.target);
      if (!root.current?.contains(target)) send.current({ type: "focusAway" });
    };
    /** @param {KeyboardEvent} event */
    const escape = (event) => {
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
      const first = /** @type {HTMLElement | null} */ (
        menu.current?.querySelector('[role="menuitem"]:not(:disabled)') ?? null
      );
      first?.focus();
    } else if (view === "activity") panel.current?.focus({ preventScroll: true });
  }, [view]);
  /**
   * @param {"share" | "activity" | "action"} item
   * @param {PageMenuAction} [action]
   */
  const choose = (item, action) => {
    pendingAction.current = action ?? null;
    dispatch({ type: "choose", item, activity: count });
    pendingAction.current = null;
  };
  /** @param {import("react").KeyboardEvent<HTMLDivElement>} event */
  const keyDown = (event) => {
    if (event.key === "Tab") {
      dispatch({ type: "tab", shift: event.shiftKey }, event);
      return;
    }
    if (!menu.current) return;
    const items = /** @type {HTMLElement[]} */ ([
      ...menu.current.querySelectorAll('[role="menuitem"]:not(:disabled)'),
    ]);
    const active = /** @type {HTMLElement | null} */ (document.activeElement);
    const index = active ? items.indexOf(active) : -1;
    /** @type {Record<string, HTMLElement | undefined>} */
    const targets = {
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
          {actions.map((action) => {
            const Icon = action.icon;
            return (
              <button
                key={action.key}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className={action.danger ? "danger" : undefined}
                onClick={() => choose("action", action)}
              >
                {Icon && <Icon size={18} aria-hidden="true" />}
                <span>{action.label}</span>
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
          <ActivityList {...activity} onReveal={onReveal} />
        </div>
      )}
    </div>
  );
}
