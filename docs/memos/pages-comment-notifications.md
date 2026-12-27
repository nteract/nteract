# Comment notifications for Pages

**Status:** Design, 2026-11-30, and the push. The host's push planner
([comment-inbox-push.ts](../../apps/pages/worker/comment-inbox-push.ts)),
its writer
([comment-inbox-writer.ts](../../apps/pages/worker/comment-inbox-writer.ts))
and the Catalog's inbox store
([user-comment-inbox.ts](../../apps/pages/worker/user-comment-inbox.ts))
are wired and on by default; `PAGES_COMMENT_INBOX=false` turns the push off
([comment-inbox-gate.ts](../../apps/pages/worker/comment-inbox-gate.ts)).
Page hosts push and Catalogs store. `/api/tools` reads the inbox and takes
read marks, and the library's Inbox shows it. An agent reads its queue with
`list_page_comments` without a Page, and there is no Recent comments dialog
or `list_comment_activity` tool. The badge counts the threads waiting on the
person, and an agent hears only of Pages it asked about
([Decided](#decided)).

## The need

The report that started this:

> When an agent replies to a comment, the user has no way of knowing that
> happened. They have to go to every page they care about, look through the
> comments, see which ones are newly answered and then decide.

Two readers have this problem. A person wants to know that someone, most
often an agent, answered them. An agent wants to know that a person left it
something to do. Both ask the same question of the same data: which threads
are waiting on me?

## Why not a crawl

"What was said lately, anywhere" is a different question, and a list that
answers it by asking every Page cannot become a notification.

- **It crawls.** Each read walks the library and asks every Page host for
  its comments. A cold library takes as long as its slowest hosts.
- **It lists every message.** A person's own comments fill the list.
- **It cannot tell an agent from a person** unless every preview carries
  `driver` and `agent`. An agent signs in as the person it works for, so its
  reply reads as that person's.
- **"New" belongs to one reader.** A baseline kept per Page in one browser's
  storage, or one agent's memory, is lost with it.

## Design

A notification is a push. When a thread changes, the Page host tells the
Catalog of each person the thread concerns. The Catalog keeps one row per
thread: the **comment inbox**. Reading the inbox is one Catalog read and
wakes no Page host.

The body-text search index already works this way. A Page host pushes its
section rows to its readers' Catalogs after an edit, records what each
Catalog acknowledged, retries on its own, and sends removals when access
ends ([search-push.ts](../../apps/pages/worker/search-push.ts)). The
comment inbox follows that pattern and reuses its record.

```mermaid
flowchart LR
  W[Comment write] --> H[Page host]
  H -->|thread rows, fenced| C1[Owner's Catalog]
  H -->|thread rows, fenced| C2[Participant's Catalog]
  C1 --> L[Library inbox]
  C1 --> T[Existing agent tools]
  C1 -.-> E[MCP Events webhook]
```

### A row is a thread

The unit is the thread, as in the Comments panel. Five replies make one row
with a count, not five notifications. The host builds each row from the
comments document:

| Field | Holds |
| --- | --- |
| `thread_id`, `status` | The thread and whether it is open or resolved |
| `quote` | The passage a selection thread points at, cut to 160 characters |
| `opening` | The first message's text, cut to 160 characters |
| `message_count` | Messages not deleted |
| `actors` | Who wrote in it: principal, driver and agent name, at most eight |
| `last` | The newest message: id, time, author (with `driver` and `agent`), text cut to 160 characters |
| `participating` | Whether the recipient's account wrote in the thread |

A push is every row one recipient should hold for one Page. The Catalog
replaces that Page's rows with it, so a push is idempotent and a deleted
thread disappears without its own message. A Page with more than 200
qualifying threads sends the 200 with the newest activity.

### Who holds a thread

Holding a row and being notified by it are two questions. Holding costs
storage, so the rule is broad. A notification costs attention, so its rule
is narrow.

The host sends a thread to:

- the Page's owner, for every thread on the Page, and
- each account that wrote a message in the thread that is not deleted. This
  is the rule behind the panel's **Mine** tab.

Each row says whether the recipient is `participating`: their account, as
the person or as their agent, wrote in the thread.

A person whose member row is a removal gets nothing, even while a Project
still admits them: the host holds the Project's access list only as a lease,
and recipients read from a lease would come and go with it. They read the
thread on the Page. A Page with no thread
has no recipients, and neither has a Page in Trash, so every Catalog removes
it; a restore pushes it back.

The owner's rows are `owned`. A participant's are `shared`: they were
admitted when they wrote, and the host cannot see a lapsed organization or
Project membership. A reader of `shared` rows confirms access with the Page
host before it shows a preview, as `search_pages` does for a shared hit.

### What notifies

The writer of a message is an **actor**: the account, the driver, and the
agent name when the client gave one. A person writes from the browser; any
other driver is an agent acting for the account
([comment-actor.ts](../../apps/pages/model/comment-actor.ts)).

A message a person wrote from the browser never notifies that person. For
every other message:

- **A thread you take part in notifies on every reply.** The row is unread
  until you mark its newest message read, or you reply.
- **A thread you only hold notifies once.** The row is unread until you read
  the thread at all. Later replies between other people move it up the list
  and are not counted.

| Case | Result |
| --- | --- |
| Your agent replies in your thread | Unread: you take part, and an agent spoke last |
| You comment from the browser | Never unread for you |
| Someone starts a thread on a Page you own | Unread once |
| Two other people keep talking in that thread after you read it | Listed, not counted |
| You reply in it, and they answer | Unread: you take part now |
| An editor who never wrote in the thread | Holds nothing |

Opening a thread marks it read: the viewer sends the id of the thread's
newest message as it displayed it, and the Catalog keeps such ids as the
thread's read marks: the one that names the row's newest message, and the
last four others it received. A mark is a message id, not a time or a
counter, so it is correct even when it arrives before the push that
describes the message. Late requests from another tab, naming older
messages, cannot make a read thread unread.

Google Docs makes the same split as a per-document setting: all comments,
comments for you, or none. A per-Page setting can sit on top of this rule
later; the rule is the "for you" default plus the first message of a thread
on your own Page.

A row is **waiting on an agent** when it is open and a person wrote its last
message. This needs no cursor and no stored state for the agent. An agent
that replies moves the thread out of its own queue.

### The owner stands in for the writer

The person who should hear about a new thread is the one who wrote the
Page. The owner is that person only outside a Project: a Project's owner
owns every Page in it, including Pages an editor adds. So today an editor
who wrote a Page in someone else's Project hears about a thread on it only
after they write in the thread, and the Project's owner holds threads on
Pages they never wrote.

The host can name who wrote a change: a tool edit by its writer record, a
browser edit by its actor's claim
([host-writers.ts](../../apps/pages/worker/host-writers.ts)). It can do so
only by reading history. Making writers recipients needs a set of writing
accounts that the host keeps as it admits changes. With that set, a writer
holds every thread on the Page as the owner does, and the once-only rule
keeps a Project owner's inbox quiet.

### Order comes from arrival

Each Catalog keeps a counter. When a push changes a thread's last message,
the row takes the next number as its `activity_seq`. The inbox sorts by it,
and a reader that wants only what is new passes the last number it saw as a
cursor.

The host picks a thread's newest message without a clock too. Automerge
names each message by the operation that created it, and a writer's next
operation is numbered above every one it has seen. A reply therefore sorts
after the message it answers whatever either clock says
([comment-order.ts](../../apps/pages/model/comment-order.ts)). Message
times are for display. An author's clock orders nothing.

### Fences and removal

Every push carries the host's ACL revision, its lifecycle revision and its
comment push revision. The push revision rises whenever the rows or the
Page's title change. A delivery with any one of the three below the stored
value is stale and changes nothing.

A removal leaves a tombstone holding the three revisions. A push applies
over a tombstone only when one of the three is higher. The push revision is
part of the tombstone because a person can stop being a recipient with no
access change: they delete their only message. When they comment again the
rows change, the push revision rises, and the push applies.

Read marks outlive a removal. A Page that leaves Trash does not notify
anyone again.

A permanent deletion is the one removal that clears read marks. The host
keeps every account it ever pushed to (`reached`), because a Catalog that
answered a Trash removal has left `held` and still has marks. The purge goes
to all of them, and it runs with the setting off: a deleted Page never
pushes again, so nothing else could take it out of an inbox. For the same
reason a purge is final in a Catalog. It applies at any revisions, and the
Page then takes no push and no read mark, so a mark-read request admitted
before the deletion cannot leave a mark behind.

### Where the state lives

| State | Home | Kind |
| --- | --- | --- |
| Threads and messages | The Page's comments document | Normative |
| What each Catalog acknowledged, and every account reached (`host/comment-inbox-push`) | Page host storage | Normative; nothing can regenerate a delivered removal |
| Thread rows (`comment_inbox_threads`) | Catalog SQLite | Projection of the comments document; `activity_seq` is assigned on arrival, so a rebuild orders by the rebuild |
| Page fences and tombstones (`comment_inbox_pages`) | Catalog SQLite | Normative |
| Read marks and the arrival counter (`comment_inbox_reads`, `comment_inbox_state`) | Catalog SQLite | Normative; the only copy |

## What a person sees

The Comments panel and its review flow stay as they are. The inbox is that
panel across Pages.

- **Library:** an **Inbox** button with the count of threads waiting on
  the person (`unread.waiting`) replaces Recent comments. The count comes
  from one `list_comment_inbox` call with
  `limit: 1`, made after the library paints. It does not ride on the
  library's listing, because a listing can be answered without the
  account's Catalog.
- **Inbox:** the panel's rows, grouped by Page where the panel groups by
  heading. The same avatars, agent badges, quote chips, and the Move, Open
  and Reply keys. Filters: For you (the default, exactly the threads the
  badge counts), Unread, Open, Resolved.
- **Opening a row** goes to the Page with `?thread=`, which the viewer
  already reads. The thread navigator can continue into the next unread
  thread on another Page.
- **Library rows and the in-Page panel** mark unread threads with a dot.

## Agents

An agent has the same two needs a harness inbox has: a queue to read, and
something that tells it to look. They are separate problems. The queue is
ours and works the same for every client. The wake-up depends on the
harness.

### Identity

An agent signs in as the account it works for. The account is verified. The
driver and the agent's name and model are what the client said about itself
([client-provenance.ts](../../apps/pages/shared/client-provenance.ts)).

That is enough here, because an agent label routes and never authorizes. An
agent can already read every thread its account can. The label only decides
which rows it is shown first. A client that lies about its name sees a
different slice of threads it could read anyway.

If agents get accounts of their own, nothing in the push changes: recipients
are accounts, and an agent's account has a Catalog.

### The queue, without a new tool

Pages lists 17 tools to an agent, 18 with search on. A tool that exists to
be polled adds a schema to every session and asks the agent to remember to
call it. Reading the queue should cost neither, so the inbox adds no tool.
An agent asks for it, in one of two forms:

- **`list_page_comments` for one Page, waiting.** `page_id` with
  `wait_seconds` or `after` reads the threads of that Page where a person
  spoke last, and can hold the call until one arrives. This is how an agent
  without MCP Events watches the Page it works on.
- **`list_page_comments` without a Page.** With `page_id` it lists one
  Page's threads. Without one it reads the inbox's `agents` view: open
  threads where a person spoke last, across Pages. That question needs no
  cursor, so a new session can ask it cold; `after` narrows it for a session
  that kept its place. Each row carries `actors`, so an agent can skip a
  thread another agent already answers in, and a `url` that opens the
  thread.

There is no `list_comment_activity` tool. A client that calls it from a
cached tool list is answered `tool_renamed`, naming `list_page_comments`.

Marking a thread read is something a person's viewer does, over
`/api/tools`. It is never an MCP tool: an agent's queue is decided by who
spoke last and keeps no marks.

### The wake-up

| Harness | Mechanism | Reaches an idle agent | State |
| --- | --- | --- | --- |
| Any | `list_page_comments`, for one Page or without a Page | No | Built |
| Any that runs a tool in the background | `wait_seconds` on that same read, which holds the call until a thread arrives, on one Page with `page_id` | While the session runs | Built. Claude Code moves an MCP call to the background after two minutes and aborts an HTTP call idle for five, so a call returns within 50 seconds and the agent calls again |
| ChatGPT, and other clients of MCP Events | `events/subscribe` with a signed webhook, or `events/poll` | Yes; an event starts a task run | Built: [MCP Events](../../apps/pages/REFERENCE.md#mcp-events) |
| Claude Code | A `UserPromptSubmit` or `SessionStart` hook that adds "N threads waiting" | No; only when a turn runs | Works with the queue read; a plugin can ship the hook |
| Claude Code | `/loop` or a scheduled task that reads the queue | While the session runs, or on a schedule of an hour or more | Works with the queue read |
| Claude Code | Channels (`notifications/claude/channel`) | Delivers on the next turn | Research preview, stdio servers only; a remote server needs a local bridge |
| MCP 2026-07-28 clients | `subscriptions/listen` with a resource subscription | Depends on the client | In the spec; the notification carries a URI only. Claude Code does not act on resource updates today |

The Catalog is the event source for all of them. A row's `activity_seq` is
the cursor MCP Events asks for, so replay after a missed delivery needs no
second log.

The order of work: the queue read first, since every mechanism uses it, and
then MCP Events, the one mechanism here that is a push to the agent and not a
read the agent has to remember. Then the `wait_seconds` argument for
harnesses with background calls. All three are built.

## Decided

- **An agent hears only of Pages it asked about.** No tool result says that
  comments wait. An agent at work on one Page has no use for a comment on
  another, and a line it didn't ask for reads as an instruction to go and
  look. It opts in for each Page: `comment.created` with `page_id` over MCP
  Events, or `list_page_comments` with `page_id` and `wait_seconds` for a
  client without them. Each request names its Page, because `/mcp` is
  stateless and a session's list of Pages would have nowhere reliable to
  live. A line on answers to calls that name a Page could be kept to that
  Page the same way. It isn't built, since a client can't decline it and one
  with MCP Events would be told twice.
- **An agent reads its queue with `list_page_comments` without a Page.**
  The MCP edge runs the call as the inbox read with `view: "agents"`
  ([mcp.ts](../../apps/pages/mcp.ts)), so the queue has one copy of its
  logic and no tool of its own. The form takes `after`, `before`, `limit`
  and `wait_seconds`; with `page_id` it keeps to one Page. Its rows leave
  out the person's fields (`unread`,
  `participating`, the counts). With the inbox off it answers
  `comment_inbox_unavailable`. `list_comment_activity` is deleted.
- **The badge counts threads waiting on you.** The library's Inbox badge
  shows `unread.waiting`: unread threads the account takes part in
  (`participating`). A new thread on a Page the account owns but never
  joined is unread and is not counted. The inbox screen's default view, For
  you (`view: "waiting"`), lists exactly those threads, and its Mark all
  read sends `view: "waiting"` so it clears only them. The read still
  answers `total` and `shared`, so a later badge for every unread thread
  needs no change to the store.
- **No count confirms access.** `waiting`, like `total`, sums the account's
  rows, and a push sends rows on shared Pages to the people who take part.
  A listing confirms each shared Page with its host; the counts do not. A
  person whose access to a shared Page lapsed can therefore see a badge for
  threads the inbox does not list. The screen then says the threads are on
  Pages the account can't open, and Mark all read clears them.

## Wider reach, later

- **Following.** A person follows a Page or a Project and holds its threads
  as a writer would.
- **Mentions.** Naming a person in a message makes them a participant. The
  comment format has no mention today.
- **A per-Page setting.** All, for you, or none.

## Order of work

1. The host's planner and the Catalog's store, with tests. Done.
2. The host writer and its routes: a `change` listener on the comments
   handle that only records, a pass run by the next live request, removal on
   purge. Done, and on by default: the Recent comments dialog it replaces is
   gone, so there is nothing to hold the push back for. The writer runs
   [search-push-writer.ts](../../apps/pages/worker/search-push-writer.ts)'s
   state machine under its own name; the two should share a runner once the
   second one has run.
3. The inbox read and the mark-read operation over `/api/tools`
   (`list_comment_inbox`, `mark_comment_inbox_read`). Done. A mark is kept
   only for a Page the inbox holds, since a Page's deletion reaches no other
   inbox; a viewer whose mark is answered `held: false` sends it once more
   a few seconds later. An agent reads the `agents` view as
   `list_page_comments` without a Page (see
   [The queue, without a new tool](#the-queue-without-a-new-tool)). Done.
4. The library inbox and the unread marks, then the deletion of the Recent
   comments dialog. The library's Inbox, the `/inbox` screen, read marks from
   the screen and the Comments panel, and the dialog's removal are done; the
   count is a `limit: 1` inbox call, as above. `list_comment_activity` is
   deleted. One part is left: unread dots on library rows and in the in-Page
   panel's list.
5. The host's set of writing accounts, and writers as recipients.
6. MCP Events delivery from the Catalog. Done
   ([mcp-events.ts](../../apps/pages/worker/mcp-events.ts)).

A Page reaches a Catalog's inbox when its host next loads: a host with
threads and no record pushes them. A Page whose host never loads stays out
until a backfill like search's asks it.

## What this does not change

Comments stay in one document per Page. If each thread becomes its own
document, the host builds the same rows from a different source and the
Catalog side is unchanged.
