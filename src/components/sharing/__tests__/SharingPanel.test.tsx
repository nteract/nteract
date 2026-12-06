import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  SharingPanel,
  type SharingAccessRow,
  type SharingPanelProps,
} from "@nteract/sharing-panel";
import { CloudSharingPanel } from "../../../../apps/notebook-cloud/viewer/sharing-panel";
import { buildCloudShareAccessProjection } from "../../../../apps/notebook-cloud/viewer/sharing-client";

const owner: SharingAccessRow = {
  id: "owner",
  kind: "acl",
  label: "Kyle Kelley",
  detail: "kyle@example.com",
  title: "Kyle Kelley",
  badge: "Owner",
  stateLabel: null,
  stateTone: null,
  removable: false,
};
const editor: SharingAccessRow = {
  ...owner,
  id: "editor",
  label: "Owen",
  detail: "owen@example.com",
  title: "Owen",
  badge: "Can edit",
  removable: true,
};
const request: SharingAccessRow = {
  ...editor,
  id: "request",
  kind: "access_request",
  removable: false,
};
function props(): SharingPanelProps {
  return {
    accessProjection: {
      accessRows: [owner, editor],
      accessSummary: "2 people",
      accessRequestRows: [request],
      accessRequestSummary: "1 request",
      runtimeAccessRows: [],
      runtimeAccessSummary: null,
    },
    busyAction: null,
    compactCopyLinkLabel: "Copy",
    copyLinkLabel: "Copy link",
    formError: null,
    inviteEmail: "",
    inviteReady: false,
    inviteScope: "viewer",
    message: null,
    messageKind: "info",
    onCopyLink: vi.fn(),
    onInviteEmailChange: vi.fn(),
    onInviteScopeChange: vi.fn(),
    onRemoveAccessRow: vi.fn(),
    onResolveAccessRequest: vi.fn(),
    onSubmitInvite: vi.fn((event) => event.preventDefault()),
    onTogglePublicAccess: vi.fn(),
    publicBusy: false,
    publicEnabled: false,
    showInitialAccessLoading: false,
  };
}

describe("SharingPanel host boundary", () => {
  it("shows controls only when backed by host capabilities and forwards native form actions", () => {
    const callbacks = props();
    const { rerender } = render(
      <SharingPanel
        {...callbacks}
        resourceLabel="page"
        description="Invite people to this page."
        sections={{ publicAccess: false, runtimeAccess: false, accessRequests: false }}
      />,
    );
    expect(screen.getByRole("heading", { name: "Share page" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Public link access" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve Owen" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove Kyle Kelley" })).toBeNull();
    const submit = screen.getByRole("button", { name: "Invite" });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Invite by email" }), {
      target: { value: "friend@example.com" },
    });
    expect(callbacks.onInviteEmailChange).toHaveBeenCalledWith("friend@example.com");
    fireEvent.change(screen.getByRole("combobox", { name: "Access" }), {
      target: { value: "editor" },
    });
    expect(callbacks.onInviteScopeChange).toHaveBeenCalledWith("editor");
    fireEvent.click(screen.getByRole("button", { name: "Remove Owen" }));
    expect(callbacks.onRemoveAccessRow).toHaveBeenCalledWith(editor);
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    expect(callbacks.onCopyLink).toHaveBeenCalledOnce();
    rerender(<SharingPanel {...callbacks} inviteEmail="friend@example.com" inviteReady />);
    fireEvent.click(screen.getByRole("button", { name: "Invite" }));
    expect(callbacks.onSubmitInvite).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Approve Owen" }));
    expect(callbacks.onResolveAccessRequest).toHaveBeenCalledWith(request, "approve");
  });

  it("gates every optional section even with populated rows", () => {
    const input = props();
    input.accessProjection.runtimeAccessRows = [{ ...owner, id: "runtime", icon: "runtime" }];
    render(
      <SharingPanel
        {...input}
        sections={{
          publicAccess: false,
          invites: false,
          accessRequests: false,
          runtimeAccess: false,
        }}
      />,
    );
    expect(screen.queryByRole("region", { name: "Public link access" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Invite by email" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Edit access requests" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Compute access" })).toBeNull();
    expect(screen.getByRole("region", { name: "Current notebook access" })).toBeInTheDocument();
  });

  it("disables busy actions and forwards all request decisions", () => {
    const input = props();
    const { rerender } = render(
      <SharingPanel {...input} inviteReady publicBusy busyAction="invite" />,
    );
    expect(screen.getByRole("button", { name: "Enable" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Invite" })).toBeDisabled();
    for (const action of ["approve", "deny", "dismiss"] as const) {
      const name = `${action[0].toUpperCase()}${action.slice(1)} Owen`;
      rerender(<SharingPanel {...input} busyAction={`request:${action}`} />);
      expect(screen.getByRole("button", { name })).toBeDisabled();
      rerender(<SharingPanel {...input} />);
      fireEvent.click(screen.getByRole("button", { name }));
      expect(input.onResolveAccessRequest).toHaveBeenLastCalledWith(request, action);
    }
    rerender(<SharingPanel {...input} busyAction="editor" />);
    expect(screen.getByRole("button", { name: "Remove Owen" })).toBeDisabled();
  });

  it("preserves notebook request callback identity and compute rows", () => {
    const accessProjection = buildCloudShareAccessProjection({
      acl: [
        {
          notebook_id: "request-notebook",
          subject_kind: "principal",
          subject: "runtime:local",
          scope: "runtime_peer",
          created_at: "2026-10-23",
          updated_at: "2026-10-23",
          created_by_actor_label: "owner",
        },
      ],
      invites: [],
      accessRequests: [
        {
          id: "request-friend",
          notebook_id: "request-notebook",
          requester_principal: "user:friend",
          scope: "editor",
          status: "pending",
          requested_by_actor_label: "Friend",
          resolved_by_actor_label: null,
          created_at: "2026-10-23",
          updated_at: "2026-10-23",
          resolved_at: null,
        },
      ],
    });
    const resolve = vi.fn();
    render(
      <CloudSharingPanel
        {...props()}
        accessProjection={accessProjection}
        onResolveAccessRequest={resolve}
      />,
    );
    expect(screen.getByRole("region", { name: "Compute access" })).toBeInTheDocument();
    const row = accessProjection.accessRequestRows[0];
    for (const action of ["approve", "deny", "dismiss"] as const) {
      fireEvent.click(
        screen.getByRole("button", {
          name: `${action[0].toUpperCase()}${action.slice(1)} ${row.label}`,
        }),
      );
      expect(resolve.mock.lastCall?.[0]).toBe(row);
      expect(resolve.mock.lastCall?.[1]).toBe(action);
    }
  });

  it("keeps labels isolated when two sharing panels are mounted", () => {
    const first = render(<SharingPanel {...props()} />);
    const second = render(<SharingPanel {...props()} resourceLabel="page" />);
    const a = within(first.container).getByRole("textbox", { name: "Invite by email" });
    const b = within(second.container).getByRole("textbox", { name: "Invite by email" });
    expect(a.id).not.toBe(b.id);
  });

  it("keeps notebook default labels, shadcn selection, public access and original records", () => {
    const acl = {
      notebook_id: "notebook",
      subject_kind: "principal" as const,
      subject: "user:anaconda:owen",
      scope: "editor" as const,
      created_at: "2026-10-23",
      updated_at: "2026-10-23",
      created_by_actor_label: "owner",
      display: {
        kind: "principal" as const,
        label: "Owen",
        principal: "user:anaconda:owen",
        email: "owen@example.com",
      },
    };
    const accessProjection = buildCloudShareAccessProjection({ acl: [acl], invites: [] });
    const remove = vi.fn();
    render(
      <CloudSharingPanel
        {...props()}
        accessProjection={accessProjection}
        onRemoveAccessRow={remove}
      />,
    );
    expect(screen.getByRole("heading", { name: "Share notebook" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Public link access" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Access" }).tagName).toBe("BUTTON");
    fireEvent.click(screen.getByRole("button", { name: "Remove Owen" }));
    expect(remove.mock.calls[0][0]).toBe(accessProjection.notebookAccessRows[0]);
    expect(remove.mock.calls[0][0].acl).toEqual(acl);
  });
});

describe("concealEmail", () => {
  it("masks the local part with a fixed width and keeps the domain", async () => {
    const { concealEmail } = await import("@nteract/sharing-panel");
    expect(concealEmail("kkelley@anaconda.com")).toBe("k•••@anaconda.com");
    expect(concealEmail("rgbkrk@gmail.com")).toBe("r•••@gmail.com");
    expect(concealEmail("Kyle Kelley")).toBe("Kyle Kelley");
  });

  it("reveals emails while the row is hovered", () => {
    render(<SharingPanel {...props()} concealEmails />);
    const row = screen.getByText("k•••@example.com").closest("li")!;
    expect(row.getAttribute("title")).toBeNull();
    fireEvent.pointerEnter(row, { pointerType: "mouse" });
    expect(within(row).getByText("kyle@example.com")).toBeTruthy();
    fireEvent.pointerLeave(row, { pointerType: "mouse" });
    expect(within(row).getByText("k•••@example.com")).toBeTruthy();
  });

  it("keeps a row unmasked after a touch tap until tapped again or dismissed outside, without toggling on scroll", () => {
    const dispatchPointer = (
      target: Element,
      type: string,
      pointerType: string,
      isPrimary = true,
    ) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "pointerType", { value: pointerType });
      Object.defineProperty(event, "isPrimary", { value: isPrimary });
      fireEvent(target, event);
    };
    const touchTap = (target: Element) => {
      dispatchPointer(target, "pointerenter", "touch");
      dispatchPointer(target, "pointerdown", "touch");
      fireEvent.click(target);
      dispatchPointer(target, "pointerleave", "touch");
    };
    const base = props();
    render(
      <SharingPanel
        {...base}
        concealEmails
        accessProjection={{
          ...base.accessProjection,
          accessRows: [
            {
              id: "inv-1",
              kind: "invite",
              label: "alice@example.com",
              detail: "Pending invite",
              badge: "Editor",
              removable: true,
              title: "alice@example.com",
            },
            {
              id: "inv-2",
              kind: "invite",
              label: "amy@example.com",
              detail: "Pending invite",
              badge: "Viewer",
              removable: true,
              title: "amy@example.com",
            },
          ],
        }}
      />,
    );
    const maskedLabels = screen.getAllByText("a•••@example.com");
    expect(maskedLabels).toHaveLength(2);
    const firstRow = maskedLabels[0].closest("li")!;
    const secondRow = maskedLabels[1].closest("li")!;

    // A scroll gesture starting on a row cancels before click and must not reveal.
    dispatchPointer(maskedLabels[0], "pointerdown", "touch");
    dispatchPointer(maskedLabels[0], "pointercancel", "touch");
    expect(within(firstRow).getByText("a•••@example.com")).toBeTruthy();

    // A touch tap stays unmasked after finger lifts.
    touchTap(maskedLabels[0]);
    expect(within(firstRow).getByText("alice@example.com")).toBeTruthy();
    expect(firstRow.getAttribute("data-concealed")).toBe("false");
    expect(within(secondRow).getByText("a•••@example.com")).toBeTruthy();

    // Tapping a button inside the revealed row does not toggle it back to masked.
    touchTap(within(firstRow).getByRole("button", { name: "Remove alice@example.com" }));
    expect(within(firstRow).getByText("alice@example.com")).toBeTruthy();

    // Tapping an outside element dismisses the reveal.
    dispatchPointer(document.body, "pointerdown", "touch");
    expect(within(firstRow).getByText("a•••@example.com")).toBeTruthy();

    // Tapping row 1 then row 2 switches reveal; re-tapping row 2 toggles masked.
    touchTap(within(firstRow).getByText("a•••@example.com"));
    expect(within(firstRow).getByText("alice@example.com")).toBeTruthy();
    touchTap(maskedLabels[1]);
    expect(within(firstRow).getByText("a•••@example.com")).toBeTruthy();
    expect(within(secondRow).getByText("amy@example.com")).toBeTruthy();
    touchTap(within(secondRow).getByText("amy@example.com"));
    expect(within(secondRow).getByText("a•••@example.com")).toBeTruthy();
  });
});

describe("SharingPanel avatars", () => {
  it("renders a circular avatar image for person ACL rows and falls back to the person icon on error or invalid URL", () => {
    const baseProps = props();
    const withAvatars = (imageUrl: string | null) => ({
      ...baseProps,
      accessProjection: {
        ...baseProps.accessProjection,
        accessRows: [
          {
            id: "acl:jesse",
            kind: "acl" as const,
            imageUrl,
            label: "Jesse Doe",
            detail: "",
            title: "Jesse Doe",
            badge: "Can edit",
            stateLabel: null,
            stateTone: null,
            removable: false,
          },
          {
            id: "acl:public",
            kind: "acl" as const,
            icon: "public" as const,
            imageUrl: "https://avatars.example/ignored.png",
            label: "Anyone with the link",
            detail: "",
            title: "Public",
            badge: "Can view",
            stateLabel: null,
            stateTone: null,
            removable: false,
          },
          {
            id: "invite:1",
            kind: "invite" as const,
            imageUrl: "https://avatars.example/ignored.png",
            label: "pending@example.com",
            detail: "",
            title: "pending@example.com",
            badge: "Can view",
            stateLabel: "Pending",
            stateTone: "pending" as const,
            removable: false,
          },
        ],
      },
    });

    const { container, rerender } = render(
      <SharingPanel {...withAvatars("https://avatars.example/jesse-1.png")} />,
    );
    const images = container.querySelectorAll("img[data-sharing-avatar]");
    expect(images).toHaveLength(1);
    const img = images[0] as HTMLImageElement;
    expect(img.src).toBe("https://avatars.example/jesse-1.png");
    expect(img.getAttribute("alt")).toBe("");
    expect(img.getAttribute("aria-hidden")).toBe("true");
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");

    // On image error, falls back to the person icon SVG.
    fireEvent.error(img);
    expect(container.querySelectorAll("img[data-sharing-avatar]")).toHaveLength(0);
    const jesseRow = screen.getByText("Jesse Doe").closest("li")!;
    expect(jesseRow.querySelector("svg")).toBeTruthy();

    // Changing imageUrl resets the error state and tries the new URL.
    rerender(<SharingPanel {...withAvatars("https://avatars.example/jesse-2.png")} />);
    const retried = container.querySelector("img[data-sharing-avatar]") as HTMLImageElement | null;
    expect(retried?.src).toBe("https://avatars.example/jesse-2.png");

    // Non-HTTPS, loopback, and private-network URLs are rejected and render the fallback icon instead.
    for (const rejected of [
      "http://avatars.example/insecure.png",
      "https://localhost/a.png",
      "https://127.0.0.1/a.png",
      "https://10.0.0.1/a.png",
      "https://169.254.169.254/a.png",
      "https://[::1]/a.png",
      "https://foo.internal/a.png",
    ]) {
      rerender(<SharingPanel {...withAvatars(rejected)} />);
      expect(container.querySelectorAll("img[data-sharing-avatar]"), rejected).toHaveLength(0);
    }
  });
});
