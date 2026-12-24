import { Check, Globe2, Link2, Mail, ServerCog, Trash2, UserRound, X } from "lucide-react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ComponentType,
  type FormEvent,
  type ComponentProps,
  type InputHTMLAttributes,
  type LabelHTMLAttributes,
  type ReactNode,
} from "react";

export type SharingAccessRequestAction = "approve" | "deny" | "dismiss";
export type SharingMessageKind = "info" | "error";
export type SharingInviteScope = "viewer" | "editor";
export interface SharingAccessRow {
  id: string;
  kind: "acl" | "invite" | "access_request";
  icon?: "person" | "public" | "runtime";
  imageUrl?: string | null;
  label: string;
  /** Identifies the account when several rows have the same visible name. */
  actionLabel?: string;
  detail: string;
  title: string;
  badge: string;
  stateLabel: string | null;
  stateTone: "success" | "pending" | null;
  removable: boolean;
  /** Current role for a row whose role the host lets the viewer change. */
  role?: string;
}
export interface SharingRoleOption {
  value: string;
  label: string;
}
export interface SharingRoleSelectProps {
  value: string;
  options: readonly SharingRoleOption[];
  disabled: boolean;
  "aria-label": string;
  onValueChange: (value: string) => void;
}
export interface SharingAccessProjection<Row extends SharingAccessRow> {
  accessRows: readonly Row[];
  accessSummary: string | null;
  accessRequestRows: readonly Row[];
  accessRequestSummary: string | null;
  runtimeAccessRows: readonly Row[];
  runtimeAccessSummary: string | null;
}
export interface SharingScopeSelectProps<Scope extends string = SharingInviteScope> {
  id: string;
  value: Scope;
  onValueChange: (value: Scope) => void;
}
export interface SharingPrimitives<Scope extends string = SharingInviteScope> {
  Button: ComponentType<
    ButtonHTMLAttributes<HTMLButtonElement> & {
      variant?: "outline" | "ghost";
      size?: "sm" | "icon";
    }
  >;
  Input: ComponentType<InputHTMLAttributes<HTMLInputElement>>;
  Label: ComponentType<LabelHTMLAttributes<HTMLLabelElement>>;
  ScopeSelect: ComponentType<SharingScopeSelectProps<Scope>>;
  /** Per-row role picker. Hosts without row roles can leave it out. */
  RoleSelect?: ComponentType<SharingRoleSelectProps>;
  Separator: ComponentType;
}
interface PanelOptions<Row extends SharingAccessRow, Scope extends string> {
  accessProjection: SharingAccessProjection<Row>;
  busyAction: string | null;
  compactCopyLinkLabel: string;
  copyLinkLabel: string;
  formError: string | null;
  inviteEmail: string;
  inviteReady: boolean;
  inviteScope: Scope;
  message: string | null;
  messageKind: SharingMessageKind;
  onCopyLink: () => void;
  onInviteEmailChange: (value: string) => void;
  onInviteScopeChange: (value: Scope) => void;
  onRemoveAccessRow: (row: Row) => void;
  onResolveAccessRequest: (row: Row, action: SharingAccessRequestAction) => void;
  onSubmitInvite: (event: FormEvent<HTMLFormElement>) => void;
  onTogglePublicAccess: () => void;
  publicBusy: boolean;
  publicEnabled: boolean;
  showInitialAccessLoading: boolean;
  resourceLabel?: string;
  title?: string;
  description?: string;
  emptyAccessMessage?: string;
  sections?: {
    publicAccess?: boolean;
    invites?: boolean;
    accessRequests?: boolean;
    runtimeAccess?: boolean;
  };
  /**
   * Show emails as `k•••@example.com` until the row is hovered or focused, so
   * a screen recording or screenshot does not capture full addresses.
   */
  concealEmails?: boolean;
  /** Roles a row with `role` set can switch between. */
  roleOptions?: readonly SharingRoleOption[];
  onChangeAccessRowRole?: (row: Row, role: string) => void;
}

export type SharingPanelProps<
  Row extends SharingAccessRow = SharingAccessRow,
  Scope extends string = SharingInviteScope,
> =
  | (PanelOptions<Row, Scope> & { primitives: SharingPrimitives<Scope> })
  | (PanelOptions<Row, SharingInviteScope> & { primitives?: undefined });

function NativeButton({ variant, size, ...props }: ComponentProps<SharingPrimitives["Button"]>) {
  return <button data-variant={variant} data-size={size} {...props} />;
}
/** Plain HTML primitives. A host that needs one different control, such as
 * its own invite roles, spreads these and replaces that one. */
export const nativePrimitives: SharingPrimitives = {
  Button: NativeButton,
  Input: (props) => <input {...props} />,
  Label: (props) => <label {...props} />,
  ScopeSelect: ({ id, value, onValueChange }) => (
    <select
      id={id}
      value={value}
      onChange={(event) => onValueChange(event.target.value as SharingInviteScope)}
    >
      <option value="viewer">Can view</option>
      <option value="editor">Can edit</option>
    </select>
  ),
  RoleSelect: ({ value, options, disabled, onValueChange, ...props }) => (
    <select
      value={value}
      disabled={disabled}
      aria-label={props["aria-label"]}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
  Separator: () => <hr />,
};
const classes = (...values: (string | false | null | undefined)[]) =>
  values.filter(Boolean).join(" ");

const EMAIL = /^([^\s@])[^\s@]*(@[^\s@]+)$/;
/**
 * `kkelley@anaconda.com` becomes `k•••@anaconda.com`. The fixed-width mask
 * hides the local part's length; the domain stays so two accounts with the
 * same display name remain distinguishable. Non-email text is unchanged.
 */
export function concealEmail(text: string): string {
  const match = EMAIL.exec(text);
  return match ? `${match[1]}•••${match[2]}` : text;
}

/** The same access roster can live in a host's own drill-in panel. */
export function CurrentAccess<Row extends SharingAccessRow>({
  accessProjection,
  resourceLabel,
  emptyAccessMessage,
  showInitialAccessLoading = false,
  busyAction,
  concealEmails = false,
  roleOptions,
  onChangeAccessRowRole,
  onRemoveAccessRow,
  Button = nativePrimitives.Button,
  RoleSelect = nativePrimitives.RoleSelect!,
}: {
  accessProjection: Pick<SharingAccessProjection<Row>, "accessRows" | "accessSummary">;
  resourceLabel: string;
  emptyAccessMessage: string;
  showInitialAccessLoading?: boolean;
  busyAction: string | null;
  concealEmails?: boolean;
  roleOptions?: readonly SharingRoleOption[] | undefined;
  onChangeAccessRowRole?: ((row: Row, role: string) => void) | undefined;
  onRemoveAccessRow: (row: Row) => void;
  Button?: SharingPrimitives<SharingInviteScope>["Button"];
  RoleSelect?: SharingPrimitives<SharingInviteScope>["RoleSelect"];
}) {
  return (
    <section
      data-sharing-access
      className="px-4 py-3"
      aria-label={`Current ${resourceLabel} access`}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Current access</h3>
        {accessProjection.accessSummary ? (
          <span className="text-xs text-muted-foreground">{accessProjection.accessSummary}</span>
        ) : null}
      </div>
      {showInitialAccessLoading ? (
        <div className="py-2 text-xs text-muted-foreground">Loading access...</div>
      ) : accessProjection.accessRows.length === 0 ? (
        <div className="py-2 text-xs text-muted-foreground">{emptyAccessMessage}</div>
      ) : (
        <ul className="divide-y divide-border/70">
          {accessProjection.accessRows.map((row) => (
            <SharingRow
              key={row.id}
              row={row}
              conceal={concealEmails}
              badge={
                row.role !== undefined && roleOptions && onChangeAccessRowRole ? (
                  <RoleSelect
                    value={row.role}
                    options={roleOptions}
                    disabled={busyAction !== null}
                    aria-label={`Role for ${row.actionLabel ?? row.label}`}
                    onValueChange={(role) => onChangeAccessRowRole(row, role)}
                  />
                ) : undefined
              }
            >
              {row.removable ? (
                <SharingRowAction
                  Button={Button}
                  label={`Remove ${row.actionLabel ?? row.label}`}
                  disabled={busyAction !== null}
                  onClick={() => onRemoveAccessRow(row)}
                >
                  <Trash2 />
                </SharingRowAction>
              ) : null}
            </SharingRow>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * Presentational sharing body used by the cloud notebook and Elements. Hosts supply access facts
 * and actions; this component does not fetch or derive authorization.
 */
export function SharingPanel<
  Row extends SharingAccessRow,
  Scope extends string = SharingInviteScope,
>(props: SharingPanelProps<Row, Scope>) {
  const {
    accessProjection,
    busyAction,
    compactCopyLinkLabel,
    copyLinkLabel,
    formError,
    inviteEmail,
    inviteReady,
    message,
    messageKind,
    onCopyLink,
    onInviteEmailChange,
    onRemoveAccessRow,
    onResolveAccessRequest,
    onSubmitInvite,
    onTogglePublicAccess,
    publicBusy,
    publicEnabled,
    showInitialAccessLoading,
    resourceLabel = "notebook",
    title = `Share ${resourceLabel}`,
    description = "Invite people, review requests, and manage link access.",
    emptyAccessMessage = `Only the owner can access this ${resourceLabel}.`,
    sections = {},
    primitives = nativePrimitives,
    concealEmails = false,
    roleOptions,
    onChangeAccessRowRole,
  } = props;
  const { Button, Input, Label, Separator } = primitives;
  const inputId = useId();
  return (
    <div className="sharing-panel">
      <header
        data-sharing-header
        className="flex items-start justify-between gap-3 border-b px-4 py-3"
      >
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">{title}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0"
          aria-label={copyLinkLabel}
          onClick={onCopyLink}
        >
          <Link2 />
          <span data-sharing-copy-full className="hidden sm:inline">
            {copyLinkLabel}
          </span>
          <span data-sharing-copy-compact className="sm:hidden">
            {compactCopyLinkLabel}
          </span>
        </Button>
      </header>

      {sections.publicAccess !== false && (
        <section
          data-sharing-public
          className="flex items-start justify-between gap-3 border-b border-l-2 border-b-border border-l-emerald-500/70 bg-emerald-500/[0.06] px-4 py-3"
          aria-label="Public link access"
        >
          <div className="flex min-w-0 items-start gap-2.5 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0">
            <Globe2 className="text-emerald-700 dark:text-emerald-300" />
            <div className="min-w-0">
              <strong className="block text-sm font-semibold">Anyone with the link</strong>
              <span className="block text-xs text-muted-foreground">
                {publicEnabled
                  ? `Can view this ${resourceLabel} without signing in`
                  : `Link access is off. Only listed people can open this ${resourceLabel}`}
              </span>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            disabled={publicBusy}
            onClick={onTogglePublicAccess}
          >
            {publicEnabled ? "Disable" : "Enable"}
          </Button>
        </section>
      )}

      {sections.invites !== false && (
        <form
          data-sharing-invite
          className="grid gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_9rem_auto]"
          onSubmit={onSubmitInvite}
        >
          <div className="grid gap-1.5">
            <Label htmlFor={`${inputId}-email`} className="text-xs text-muted-foreground">
              Invite by email
            </Label>
            <Input
              id={`${inputId}-email`}
              name="invite-email"
              type="email"
              value={inviteEmail}
              placeholder="name@example.com"
              autoComplete="email"
              onChange={(event) => onInviteEmailChange(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${inputId}-scope`} className="text-xs text-muted-foreground">
              Access
            </Label>
            {props.primitives ? (
              <props.primitives.ScopeSelect
                id={`${inputId}-scope`}
                value={props.inviteScope}
                onValueChange={props.onInviteScopeChange}
              />
            ) : (
              <nativePrimitives.ScopeSelect
                id={`${inputId}-scope`}
                value={props.inviteScope}
                onValueChange={props.onInviteScopeChange}
              />
            )}
          </div>
          <Button
            type="submit"
            className="self-end"
            disabled={!inviteReady || busyAction === "invite"}
          >
            <Mail />
            Invite
          </Button>
          {formError ? (
            <div
              className="col-span-full rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
              role="alert"
            >
              {formError}
            </div>
          ) : null}
        </form>
      )}

      {sections.accessRequests !== false && accessProjection.accessRequestRows.length > 0 ? (
        <>
          <Separator />
          <section
            className="border-l-2 border-amber-500/60 bg-amber-500/[0.05] px-4 py-3"
            aria-label="Edit access requests"
            data-sharing-requests
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold">Edit requests</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Approve collaborators you recognize, or dismiss stale requests.
                </p>
              </div>
              {accessProjection.accessRequestSummary ? (
                <span className="shrink-0 text-xs text-muted-foreground">
                  {accessProjection.accessRequestSummary}
                </span>
              ) : null}
            </div>
            <ul className="divide-y divide-border/70">
              {accessProjection.accessRequestRows.map((row) => (
                <SharingRow key={row.id} row={row} conceal={concealEmails}>
                  <SharingRowAction
                    Button={Button}
                    label={`Approve ${row.label}`}
                    disabled={busyAction === `${row.id}:approve`}
                    onClick={() => onResolveAccessRequest(row, "approve")}
                  >
                    <Check />
                  </SharingRowAction>
                  <SharingRowAction
                    Button={Button}
                    label={`Deny ${row.label}`}
                    disabled={busyAction === `${row.id}:deny`}
                    onClick={() => onResolveAccessRequest(row, "deny")}
                  >
                    <X />
                  </SharingRowAction>
                  <SharingRowAction
                    Button={Button}
                    label={`Dismiss ${row.label}`}
                    disabled={busyAction === `${row.id}:dismiss`}
                    onClick={() => onResolveAccessRequest(row, "dismiss")}
                  >
                    <Trash2 />
                  </SharingRowAction>
                </SharingRow>
              ))}
            </ul>
          </section>
        </>
      ) : null}

      <Separator />
      <CurrentAccess
        accessProjection={accessProjection}
        resourceLabel={resourceLabel}
        emptyAccessMessage={emptyAccessMessage}
        showInitialAccessLoading={showInitialAccessLoading}
        busyAction={busyAction}
        concealEmails={concealEmails}
        roleOptions={roleOptions}
        onChangeAccessRowRole={onChangeAccessRowRole}
        onRemoveAccessRow={onRemoveAccessRow}
        Button={Button}
        RoleSelect={primitives.RoleSelect}
      />

      {sections.runtimeAccess !== false && accessProjection.runtimeAccessRows.length > 0 ? (
        <>
          <Separator />
          <section className="px-4 py-3" aria-label="Compute access" data-sharing-runtime>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Compute access</h3>
              {accessProjection.runtimeAccessSummary ? (
                <span className="text-xs text-muted-foreground">
                  {accessProjection.runtimeAccessSummary}
                </span>
              ) : null}
            </div>
            <ul className="divide-y divide-border/70">
              {accessProjection.runtimeAccessRows.map((row) => (
                <SharingRow key={row.id} row={row} conceal={concealEmails} />
              ))}
            </ul>
          </section>
        </>
      ) : null}

      {message ? (
        <div data-sharing-message className="px-4 pt-3 pb-4">
          <div
            className={classes(
              "rounded-md border px-2.5 py-2 text-xs",
              messageKind === "error"
                ? "border-destructive/40 bg-destructive/10 text-destructive"
                : "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
            )}
            data-kind={messageKind}
            role={messageKind === "error" ? "alert" : "status"}
          >
            {message}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Owns row geometry for every section so trailing controls line up. The action
 * column is reserved even when a row has no buttons, and is pulled right by the
 * icon button's 6px padding so glyphs — not button boxes — land on the content
 * edge, matching where plain text ends in button-less rows.
 *
 * With `conceal`, emails stay masked until the pointer is over the row, focus
 * is inside it, or a touch user taps the row to toggle reveal (since touch
 * screens fire `pointerleave` on lift and don't focus controls on tap). The row
 * tooltip is dropped while masked so it cannot leak the address either.
 */
const INTERACTIVE_TARGET =
  'button, select, a, input, [role="button"], [role="link"], [role="menuitem"], [role="combobox"], summary, [contenteditable]';

function SharingRow({
  row,
  conceal = false,
  badge,
  children,
}: {
  row: SharingAccessRow;
  conceal?: boolean;
  badge?: ReactNode;
  children?: ReactNode;
}) {
  const rowRef = useRef<HTMLLIElement | null>(null);
  const lastTouchTapRef = useRef(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [touchRevealed, setTouchRevealed] = useState(false);
  useEffect(() => {
    if (!conceal || !touchRevealed) return;
    const onOutsidePointerDown = (event: PointerEvent) => {
      if (rowRef.current && !rowRef.current.contains(event.target as Node | null)) {
        setTouchRevealed(false);
      }
    };
    document.addEventListener("pointerdown", onOutsidePointerDown, true);
    return () => document.removeEventListener("pointerdown", onOutsidePointerDown, true);
  }, [conceal, touchRevealed]);
  const masked = conceal && !hovered && !focused && !touchRevealed;
  const show = (text: string) => (masked ? concealEmail(text) : text);
  return (
    <li
      ref={rowRef}
      data-sharing-row
      data-concealed={conceal ? String(masked) : undefined}
      title={masked ? undefined : row.title}
      onPointerEnter={
        conceal
          ? (event) => {
              if (event?.pointerType !== "touch") setHovered(true);
            }
          : undefined
      }
      onPointerLeave={
        conceal
          ? (event) => {
              if (event?.pointerType !== "touch") setHovered(false);
            }
          : undefined
      }
      onPointerDown={
        conceal
          ? (event) => {
              lastTouchTapRef.current = event?.pointerType === "touch" && event.isPrimary !== false;
            }
          : undefined
      }
      onPointerCancel={
        conceal
          ? () => {
              lastTouchTapRef.current = false;
            }
          : undefined
      }
      onClick={
        conceal
          ? (event) => {
              if (!lastTouchTapRef.current) return;
              lastTouchTapRef.current = false;
              const target = event.target as HTMLElement | null;
              if (target?.closest(INTERACTIVE_TARGET)) return;
              setTouchRevealed((current) => !current);
            }
          : undefined
      }
      onFocus={conceal ? () => setFocused(true) : undefined}
      onBlur={
        conceal
          ? (event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                setFocused(false);
            }
          : undefined
      }
      className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-3 py-2.5 [&>svg]:size-4 [&>svg]:shrink-0"
    >
      <SharingRowIcon row={row} />
      <div data-sharing-person className="min-w-0">
        <strong className="block truncate text-sm font-medium">{show(row.label)}</strong>
        <span className="block truncate text-xs text-muted-foreground">{show(row.detail)}</span>
      </div>
      <div data-sharing-badges className="flex items-center gap-1.5">
        {badge ?? <span className="text-xs font-medium text-muted-foreground">{row.badge}</span>}
        {row.stateLabel ? (
          <SharingStateLabel tone={row.stateTone}>{row.stateLabel}</SharingStateLabel>
        ) : null}
      </div>
      <div data-sharing-actions className="-mr-1.5 flex min-w-7 items-center justify-end">
        {children}
      </div>
    </li>
  );
}

function SharingRowAction({
  Button,
  label,
  disabled,
  onClick,
  children,
}: {
  Button: SharingPrimitives["Button"];
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="size-7 shrink-0"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

function SharingStateLabel({
  tone,
  children,
}: {
  tone: SharingAccessRow["stateTone"];
  children: ReactNode;
}) {
  return (
    <span
      className={classes(
        "text-xs font-semibold",
        tone === "success" && "text-emerald-700 dark:text-emerald-300",
        tone === "pending" && "text-amber-700 dark:text-amber-300",
        !tone && "text-muted-foreground",
      )}
      data-tone={tone ?? undefined}
    >
      {children}
    </span>
  );
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    const v6 = host.slice(1, -1);
    return (
      v6 === "::1" ||
      v6 === "::" ||
      v6.startsWith("::ffff:") ||
      /^fe[89ab][0-9a-f]:/.test(v6) ||
      /^f[cd][0-9a-f]{2}:/.test(v6)
    );
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  return false;
}

function validSharingImageUrl(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !value || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !isPrivateOrLoopbackHost(url.hostname) &&
      url.href.length <= 2048
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function SharingRowIcon({ row }: { row: SharingAccessRow }) {
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  if (row.kind === "invite") {
    return <Mail className="text-muted-foreground" />;
  }
  if (row.kind === "access_request") {
    return <UserRound className="text-muted-foreground" />;
  }
  if (row.icon === "runtime") {
    return <ServerCog className="text-muted-foreground" />;
  }
  if (row.icon === "public") {
    return <Globe2 className="text-emerald-700 dark:text-emerald-300" />;
  }
  const imageUrl = validSharingImageUrl(row.imageUrl);
  if (imageUrl && brokenUrl !== imageUrl) {
    return (
      <img
        data-sharing-avatar=""
        src={imageUrl}
        alt=""
        aria-hidden="true"
        referrerPolicy="no-referrer"
        loading="lazy"
        decoding="async"
        width={16}
        height={16}
        className="size-4 shrink-0 rounded-full object-cover"
        onError={() => setBrokenUrl(imageUrl)}
      />
    );
  }
  return <UserRound className="text-muted-foreground" />;
}
