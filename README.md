# Tightbeam Chat

An original, embeddable TypeScript/React conversation and Markdown composer for **one session selected by the host application**. The package also exports a React-free runtime and a host transport interface. It does not select sessions, acquire credentials, or manage a gateway.

## Current status

The browser example connects the component to one selected Tightbeam Gateway and session. Compatibility follows the responses and connections Chat actually uses; it does not depend on a release, build, source, or protocol identifier. It loads retained history, follows source-backed turn provenance, renders the human exchange with safe Markdown, subscribes to live changes, and sends human messages. See the [wire mapping and coverage limits](docs/public-019-profile.md). Automated fixtures and isolated released-Gateway checks remain separate from deployed-host acceptance.

The repository is distributed under the [MIT License](LICENSE). Dependency and distribution notices are inventoried separately in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Open Chat with a selected target

To ask an agent for a complete link by target name, install the [named-target Chat skill](skills/README.md). It resolves the exact Gateway and session for the link.

The browser entry accepts a nonsecret `gateway` origin and exact `session` key. It uses URL query APIs so reserved characters in either value round-trip. The gateway must be an HTTP(S) origin without credentials, path, query, or fragment. Only those two parameters are accepted; tokens and other credentials never belong in the link.

For a configured root with no query string, the private server supplies `GET /chat-config.json` at the Chat origin. It returns JSON with a canonical `gateway` origin and the exact nonempty `sessionKey`, for example `{ "gateway": "https://gateway.example", "sessionKey": "agent:example/chat" }`. These values select a target; they are not credentials. The browser fetches this configuration at runtime, so one built asset set can serve different private deployments. A complete valid link overrides the configured default. A malformed, incomplete, duplicate, or extra query parameter is rejected without displaying its raw value or connecting to the requested target; when a valid default exists, Chat offers an explicit link back to the configured entry. If no valid default is available at the root, Chat shows an empty state rather than a placeholder target.

On the authorized private network, opening a complete link loads the selected conversation through the Chat service's deployment-owned Gateway provisioning. The browser does not sign in, pair a device, or accept a token; Gateway credentials remain inside the server. A target without a matching provisioned Gateway stays selected and is reported unavailable, with no substitution to the configured default.

Use the private HTTPS entry on the authorized network. Localhost remains available for development. The browser sends gateway HTTP and WebSocket traffic through the Chat origin's same-origin bridge; HTTPS pages use HTTPS/WSS on that origin, avoiding browser mixed-content requests to the selected gateway.

For local development, use Node 24 or later and open a named target with a complete nonsecret link such as `/?gateway=https%3A%2F%2Fgateway.example&session=agent%3Aexample%2Fchat`:

```sh
npm ci
npm run example
```

The Vite example binds to loopback and its bridge is development-only. Do not expose it to a network or put a proxy/tunnel in front of it. A private production origin must serve the built example, runtime config, and same-origin `/gateway/` HTTP and WebSocket bridge over HTTPS. This candidate does not establish a deployed server, device route, or certificate.

The example loads the newest tail in chronological order with the viewport at the newest end; scrolling to the oldest loaded edge automatically prepends older history while preserving the reading position. The conversation hides non-human activity and structural transition bubbles while retaining canonical history. The floating composer stays usable during refresh, shows recoverable send failures in their own bubbles, and renders Markdown safely with selectable text. The private entry provides this surface through the provisioned Chat service without a separate browser sign-in. Sending still depends on the selected Gateway connection and its ordinary operation rules; opening a link does not authorize an automated test message.

```sh
npm run check
npm test
npm run build
```

`npm run build` emits the component library into `dist`. It does not build or deploy the example server. This repository is not published to npm.

## CI compatibility journeys

The compatibility workflow runs on pull requests that change any file outside `docs/**` and Markdown files, so new shared build inputs and shipped Chat paths are included. It checks the supported Tightbeam releases against a source build for pull requests; the release workflow calls the same matrix with the packaged Chat. Its uploaded compatibility artifact keeps each journey's evidence and a receipt under `compat-result/receipts/` with the tested commit, command, runner OS and architecture, exit code, and evidence path. Live work item pill replay receipts are kept separately for Chromium and WebKit.

## Work item view

Tapping a work item pill, a work item ID in a message or in a notice between messages, or a search result opens the work item view. Search sits beyond the leftmost pill: it shows with a mouse, and on touch the strip rests with it just out of view, so swiping right at the first pill reveals it. In Chat and Tuner the view fills the conversation above the strip, which stays in reach: the open item's pill is shown pressed, another pill opens that item instead, and the x, Escape or pressing the open pill again returns to the chat; the x and Escape put focus back where the view was opened from. Tab moves through what is in sight while the view is open: the view, the strip under it and the composer. The same view is a page of its own at `/work-items/<work item ID>` (the older `/work-item?wi=<work item ID>` address also works). In the embedded view, the short ID links to that standalone page. On the standalone page, use the labeled Copy ID action beside the short ID to copy the full ID; “Copied” briefly confirms success. On widths too narrow for the short ID, the full ID in the record is the same action.

The view has two parts. The top is the work item: its status, title, one line saying where it stands, and its plan steps. **Record** opens the request as it was written, who owns delivery, when it was opened, its full ID, **Insert work item ID** where the composer can take it, and the latest recorded activity; the request and the activity are read only when the record is opened, and the activity only where the Gateway lets the reader trace the item. The bottom is the **Agent chain**: a drawing of the agents with assignments on the item and what each depends on, with the selected agent's readout directly under it.

When the agent wrote a plan for the work item, the view shows its steps, each with one mark and its name. Not started is a dashed ring and a step in progress a filled disc with **Now**; where the Gateway records several steps in progress at once, each one is marked. A plain tick is a step its agent marked done that nobody else has confirmed; the tick in a green seal is one someone else confirmed, through a review, a passed test or check, a merge or release, or the reader's reply. An agent's own note never seals its own step. A failed step says what failed in red under its name. The Gateway decides what confirms a step, and any confirmation it sends seals it. Where the Gateway records agents or assignments with a step, the step's row shows those agents, by their signatures and names, or by signatures alone on a phone. Tapping a step opens it in place to say who marked it and who confirmed it, just "Confirmed" when who confirmed it is private, or that nobody else has; it lights the step's recorded agents in the chain and selects the first of them for the readout. Selecting an agent marks the steps recorded with it. In a plan of fifty steps or more, each run of two or more sealed steps folds into one row that opens and closes on a tap; plain ticks, failures, the current step and steps not started stay in view. Who is on a step comes only from those recorded links: who last edited a step, who confirmed it and a matching title never make an agent its assignee. A Gateway that records no links and one current step shows one step in progress and no agents on the rows.

A step can say what evidence would prove it. On a Gateway that sends that evidence, such a step shows two things apart: what was reported, by its mark, and what the Gateway holds, in words under its name, such as **Reviewed**, **Waiting for evidence**, **Review says otherwise**, **Changed since review** or **Evidence unknown**. A decision that matches the requested option says **Choice matched**, including when that option is a refusal. The Gateway supplies its state and observation time; protected request and conversation details remain restricted in the scoped receipt. A review is called a review and a tool's own report a tool report; neither is shown as more. The green seal is drawn only while the step is marked done and the Gateway says all of its evidence is satisfied, so a confirmation never seals such a step, and evidence that arrives before the report does not mark the step done. Opening the step puts **Claimed** and **Witnessed** side by side: who reported it and when, and each thing it asks for with what the Gateway has for it, when that was seen, and **Receipt restricted** where the reader may not open what is behind it. Chat reads version 1 of this field, and only whole: a later version, a missing field or a value it does not know shows **Evidence unavailable** and never a seal. For a review, the open step also says who reviewed, what they said and the exact revision they looked at, read from the Gateway's evidence collection for that one step. The reviewer is whoever gave the verdict, as the receipt records it, never whoever holds the review's assignment now; where the reader may not see who that was, it says **A reviewer**. What stood before is listed under **Earlier**: an approval that a later request for changes withdrew stays there, dated. An earlier answer the reader may not open is named by the kind of source the step records for the same thing, and where the step records none it names no kind: **Evidence matched**, never a review or a measurement. Those receipts are read when the step is opened and again whenever the item is read at a newer version; an answer from an older version is dropped. Where the reader may not open a receipt it says **Receipt restricted**, and where the read fails it says the receipts could not be read; neither changes what the step shows as witnessed. On a Gateway that has no such collection the step reads from the item alone. After the change connection is lost or misses a notice, or a later read of the item fails, evidence is shown dimmed as last read until the item has been read again. That holds however the item was opened, a strip pill's item included. A read that answers with the item while the connection is up ends it: the view's own, or the strip's for one of its pills. An item opened while the connection is known to be down is as last read from the start. Every seal that rests on evidence follows: the line under the title and a folded run of confirmed steps say **as last read** too. Where nothing will read the item again on its own, the view says to open it again instead of saying that it is being read. Receipts are not read while it is dimmed, and the item being read again does not make them current: the reviewer's line and the **Earlier** list stay dimmed, with **Receipts as last read**, until their own read answers. A step that asks for no evidence, and every step on a Gateway that sends none, reads exactly as before.

In the chain, a circle is an agent with the assignments it holds, and a diamond is an event an agent waits for: a timer, a notice, another work item, another agent's answer, or the reader's own answer. An assignment hangs off the one it reviews or was opened under; the item's delivery owner is the root. A link reads "depends on" and is dashed once every assignment at its far end has closed. A closed assignment says how it ended: finished, revoked or surrendered, and only a completed one is called finished. Selecting a symbol, with a tap or with Enter or Space, shows what that agent is doing and what it is waiting on, from the same reads the pills use, and the last thing it said in its own chat, read again each time one of its turns ends while it stays selected (where the Gateway sends live changes), as the way into that chat: in a host that declared itself this is a `tuner://agent/open?session=<session key>` link, an ordinary navigation the host catches; on the web it is this Chat's `/tuner?session=<session key>`, which Tuner on the web opens in place. Selecting the agent of the conversation the view was opened from returns to it. **Trace critical path** follows the waits that were read, from the delivery owner to where the work stops. Work that is no longer open keeps its drawing with every link dashed: a completed dependency for work closed as completed, a past dependency for work that ended any other way.

## Tuner on the web

The Chat server also serves Tuner at `/tuner`: the configured Chat user's agents beside one conversation, like the desktop and iPad Tuner apps. The conversation pane is this repository's Chat component, connected the same way as the root page, which stays unchanged.

- **Sidebar.** Replies, Recent and Agents are collapsible sections with count pills, and each section's open state is remembered. Agents is the tree of active agents under their current parents; branches collapse. Each row shows the agent's name and, under it, the logo of the company that makes the harness it runs on now, then its archetype, model and effort. The name filter matches all query words in any order and keeps a match's ancestors visible as grey context; the archetype menu filters by one or more archetypes. Counts follow the filters.
- **Live list.** The last list shows at once from the browser's storage and is then read again. Agents appear and disappear as they are created and retired, and move when they get a new parent; retiring the agent on screen closes its conversation. When the server reports agents it could not read, the sidebar and Spotlight say how many. While the list loads a spinner shows beside Agents; if it fails, a warning icon there opens the error text with a Copy button.
- **Replies.** A conversation enters Replies when a reply arrives while this browser is not showing it, or while a prompt sent from this browser waits for its reply (with a spinner, also shown in Recent and the tree). A waiting row stays in Replies while its conversation is on screen, until the reply arrives; a reply that arrives on screen is read and is left out. Reading a conversation on any device clears it, through the shared read markers; each row's x dismisses it. Clearing on other devices, and an x that clears them too, need the server's read-marker route: a configured Chat user (`CHAT_DEFAULT_PRINCIPAL_KEY`). Without it, reading or dismissing clears the row in this browser only. Replies and spinners survive a reload and are caught up as soon as the change connection opens: each conversation's newest message number shows which ones have messages this browser has not seen, and only those are read, back to the last message seen; messages that arrived while the page was open are not read again (a conversation whose catch-up read failed, or any conversation when the message numbers could not be read, is read again at the next catch-up), except that a conversation is read back to a waiting prompt whose turn has not yet been seen to start. A spinner stops when the agent answers that prompt or its turn ends or fails, including a turn that ended without writing anything while the page was closed, which catching up reads from the conversation's turns; output from a turn another agent started does not stop it or count as a reply.
- **Recent.** The last ten chosen agents; one still waiting for a reply stays listed past ten. Each row's x removes it.
- **Spotlight.** Ctrl+Space, Cmd+K, or Ctrl+K outside the conversation searches every active agent; on a first visit it shows a loading spinner until the list arrives. Ctrl+\\ toggles the sidebar and Ctrl+/ focuses its filter. The sidebar toggle floats over the conversation and its state is remembered.
- **Narrow windows.** Below 760 px the sidebar is a drawer over the conversation that closes when you choose an agent.
- **Status dot.** Chat's status dot opens the connection details, where Tuner shows the agent's harness with its maker's logo, model and effort; Reconnect appears when Chat is not connected.
- The selected conversation is in the address (`/tuner?session=<percent-encoded session key>`), so reloads and links keep it. Colours follow the system's light or dark appearance with the shared Nordic palette.
- **Link query.** `/tuner` takes the same query as the root page: `session` and, optionally, `gateway`. Tuner always shows the agents of the Chat service's own Gateway; when `gateway` names a different one (compared as canonical origins), the page says so above the conversation. A link to an agent that is no longer active says so too, naming the agent as the list did (or its session key), and opens no conversation; the same notice appears when the agent on screen retires.
- **Tuner links in messages.** Clicking a link to this Chat's own `/tuner?session=…` in a message switches to that conversation in place, as choosing it in the sidebar does, and puts it in the address; one that names another Gateway shows the same notice as opening the page with it. Choosing another agent, or going Back, clears the notices. A modified or middle click, every other web link, and Chat's root page still open a new tab.

Tuner's server routes are listed in [the private server notes](docs/private-server-release.md). `scripts/compat/tuner.mjs` checks all of this in headless Chrome against a published Tightbeam on a scratch base of its own, including that the root page is unchanged, and keeps screenshots; the compatibility workflow runs it. It and `scripts/compat/run.mjs` start the Tightbeam CLI and Gateway from a scratch directory beside that base, so running them from inside an agent's workdir does not reach that agent's org.

## Embed one selected session

```tsx
import { TightbeamChat, createTightbeamAdapter } from '@clickety-clacks/tightbeam-chat';
import '@clickety-clacks/tightbeam-chat/style.css';

// The host owns Gateway authentication and supplies the backend profile.
// The browser example validates responses and connections as Chat uses them.
const adapter = createTightbeamAdapter(transport, profile);

<TightbeamChat
  sessionKey={hostSelectedSessionKey}
  identityKey={hostPrincipalGeneration}
  adapter={adapter}
  renderMessage={(record, context) =>
    record.kind === 'message' && record.messageType === 'my-kind'
      ? <MyKindView record={record} copyText={context.copyText} />
      : undefined}
/>;
```

A host may pass `connectionDetails`, a list of `{ label, value }` rows for the connection details popup that opens from the status dot. A row labelled like one of Chat's own (Gateway, Session, Agent, Model, Harness) shows the host's value in its place; other rows follow Chat's. Without it the popup is unchanged.

A host may pass `onWebLinkClick(url)` to take plain clicks on web links in messages: return `true` and Chat keeps the browser from opening the link; see [Web links in an embedding page](docs/host-composer.md#web-links-in-an-embedding-page). Without it every web link opens in a new tab.

The host chooses `sessionKey`, owns the human principal and authenticated REST/Firehose connections, and changes `identityKey` when that principal or transport lifetime changes. The component opens one isolated runtime for that selection and disposes it on switch or unmount. There is no sidebar, picker, terminal, provider control, attachment composition, or credential UI. See [the browser example](examples/main.tsx) for a complete local host and [the adapter contract](docs/adapter-contract.md) before connecting a real target.

## Host-supplied composer, version 1

An embedding page may supply its own composer while Chat keeps rendering the transcript. The full [version 1 protocol contract](docs/host-composer.md) defines every command and event. The opt-in is in the top-level Chat page itself; Chat does not accept these commands through `postMessage` or another cross-window channel. A page without a declaration behaves as standalone Chat. An unsupported or malformed declaration is declined and also leaves the normal web composer available.

Set the declaration before mounting Chat. The public names are fixed for version 1:

```js
window.__TIGHTBEAM_CHAT_HOST__ = {
  versions: [1],
  onEvent(event) {
    if (event.event === 'ready') {
      // Show the native composer only now, and retain this lifetime and target.
    }
    if (event.event === 'connection') {
      // Update the host's connection indicator independently from Send.
    }
  },
};
```

Chat exposes `window.__TIGHTBEAM_CHAT_COMMAND__`. When the host user submits text, call it with a fresh `c_` plus UUIDv4 correlation. The command is synchronous; rejections post nothing and do not change an existing attempt. Sending exactly `/settings` after trimming surrounding whitespace opens Settings and returns `rejected` with reason `local-command`; Chat records no send attempt. Other slash-prefixed text is sent unchanged.

```js
window.__TIGHTBEAM_CHAT_COMMAND__({
  type: 'send',
  lifetimeId: latestReady.lifetimeId,
  sessionKey: latestReady.sessionKey,
  correlationId: `c_${crypto.randomUUID()}`,
  content: draft,
});
```

When the latest `connection` event says `reconnecting` or `disconnected`, the host may reconnect the live feed without reloading the page:

```js
window.__TIGHTBEAM_CHAT_COMMAND__({
  type: 'reconnect',
  lifetimeId: latestReady.lifetimeId,
  sessionKey: latestReady.sessionKey,
});
```

The first `ready` arrives only after the selected-session subscription and canonical history catch-up are ready. Its fields are `version: 1`, `lifetimeId`, `sessionKey`, `gatewayOrigin`, `agentDisplayName`, and `capabilities: { text: true, reconnect: true }`. It carries no credential, token, device secret, model or harness detail. V1 also accepts JPEG/PNG photos when the optional `capabilities.attachments` field is present; see the [native photo contract](docs/host-composer.md#native-photos) for the base64 envelope and retry rules.

Immediately after each `ready`, Chat sends `connection` with that lifetime and one of `connected`, `reconnecting`, or `disconnected`. It sends another `connection` event only when the live-feed state changes. This is the same state shown by standalone Chat's status dot. While Chat retries the live feed, the state stays `reconnecting` however long the outage lasts; `disconnected` means Chat is not retrying. Connection events never change send availability or any send attempt. The host keeps sending enabled from `ready` until `unavailable` or `lifetime-ended`, even while updates reconnect or are disconnected.

The `reconnect` command acts only for the current ready lifetime and selected session while the feed is reconnecting or disconnected. It starts the existing in-place recovery immediately, replacing a scheduled retry. It has no effect when connected, not ready, unavailable, or given an old lifetime or session. It preserves the current lifetime, visible messages, and the newest or reader position, and emits progress only through `connection`; it does not change send outcomes or reload the page. While opted in, Chat has no live-feed Reconnect control in the transcript. Feature-specific recovery notices keep their own recovery actions.

`ready` means Chat can accept a host send command for the selected lifetime; it does not guarantee that every message will be accepted. A change-feed disconnect or reconnect alone does not make host sending unavailable: the same lifetime stays ready, Chat emits no `unavailable` event for that feed change, and authorized sends remain usable. Chat emits `unavailable` only when the selected session is missing, authorization is lost, or the send endpoint actually refuses a message. For an endpoint refusal, Chat first reports the attempt as `failed/refused` with the endpoint detail, then reports `unavailable` with reason `send-refused`. If that refusal is specific to the message and the selected session remains ready and authorized, Chat emits `ready` again immediately for the same lifetime so a separate message can be sent without waiting for unrelated activity. A host command rejected as `not-ready` posts nothing; Chat emits `ready` for that lifetime again when it can accept host sends. Feed-only reconnects do not create an unavailable/ready cycle.

The host's status dot is the sole connection indicator: green means connected, yellow means reconnecting, and red means disconnected. Standalone Chat keeps its existing details action with Reconnect when the feed is disconnected or reconnecting. Chat does not repeat connection state as text in the conversation or composer. A pending message reads `Sending…` while Chat retries its human-send path; this does not mean the Gateway acknowledged it. Feed-only reconnects do not change the send state or add a connection notice. If a page lifetime ends before delivery is settled, the host may show that delivery status is unknown while keeping the draft and correlation, but it must not display a separate disconnected indicator or claim the send failed.

When a hidden page or host view returns to the foreground, Chat checks the live feed against its existing heartbeat deadline. If the feed became stale while suspended, Chat starts the existing in-place reconnect and cursor catch-up, preserving the loaded conversation and reader position where supported. The connection event and status dot continue to reflect the runtime's recovery state.

Every attempt event carries `lifetimeId`, `correlationId`, and its per-lifetime `attempt` number. `accepted` only means the Gateway acknowledged the post. `delivered` means Chat later reconciled the canonical conversation row for the selected session, device and correlation; it says nothing about whether the agent read or answered. One attempt ends with exactly one `delivered`, `failed`, or `uncertain` event. A typed refusal is `failed` with reason `refused` and its Gateway code in `detail`. A terminal delivery failure means the Gateway definitely refused that send. `retry-unavailable` means Chat did not submit another frame for that user-requested retry; it does not settle the delivery outcome of an earlier ambiguous post. Uncertain reasons are `ack-lost`, `accepted-unreconciled`, and `lifetime-ended`.

The command rejection reasons are checked in this order: `local-command`, `not-ready`, `target-mismatch`, `invalid-correlation`, `empty`, `attempt-in-flight`, `already-delivered`, and `correlation-conflict`. Each rejection preserves all prior attempt state. A user-requested retry uses `retry: true`, the same correlation and byte-for-byte content. Chat first checks canonical history; it posts again only if the current profile supports the existing human-send deduplication. If a human-send socket drops before acknowledgement, Chat automatically reconnects and re-asks with the same client ID and content when that deduplication capability is present; a failed reconnect does not turn a possibly posted message into a final failure. Chat never creates a new ID or changes content automatically. Edited content is a new logical message with a new correlation.

When a Settings or What's new dialog opens or closes, Chat sends `overlay` with `open: true` or `open: false` for the current ready lifetime. If a dialog is already open when `ready` arrives, Chat sends the required `connection` event and then immediately sends `overlay` with `open: true`. While a dialog is open, the host gives keyboard input to the Chat page; when the last dialog closes, the host returns focus to its composer. Hosts that ignore `overlay` continue to work as before.

On `unavailable`, disable host sending and keep the host draft; a feed-only reconnect never triggers it. A later `ready` in that same lifetime re-enables it. If a send is still unresolved, keep its delivery status pending; do not replace the connection dot with a “Not connected” connection-state notice or report a terminal delivery failure unless the Gateway definitely refused the send. On `lifetime-ended`, send nothing until the next `ready`; target or principal changes create a new opaque lifetime. On page reload Chat requires a fresh declaration and fresh `ready` before it hides the HTML composer again. Page hiding, replacement, or process termination alone does not prove a send failed; do not show a delivery warning solely because no terminal event arrived. When Chat returns, settle by the same client ID from the Gateway acknowledgement or canonical history before offering an explicit same-correlation retry. Keep the draft and any correlation still held. If an app restart loses the correlation, a restored draft is sent only after a new user action with a new correlation and without `retry`; that may create a second canonical row, so present it as a new send.

Chat removes its HTML composer and reserved bottom space only after the first `ready`. It keeps the transcript at the newest message or the reader's visible anchor as the host resizes the web view; the host passes no keyboard geometry and leaves its existing landscape side-inset variables unchanged. Host-originated local bubbles say `Sending…` while pending and show failure or uncertainty without Chat retry or text-restore controls. While opted in, Chat shows no status dot, popup, connection-state text, or inline Reconnect control for a feed-only error in the transcript; feature-specific notices remain. The native host owns the green/yellow/red connection dot and its recovery action. Without a supported opt-in, standalone Chat keeps its dot and details action, with no duplicate connection-state text in the conversation or composer.

The host injects the declaration only into the top-level main frame for the configured private Chat origin and ignores events from other frames or origins. The seam is in-page only: do not use cross-window messaging, and send no credentials through it. The Chat server's existing origin checks protect its browser service; they do not cover this seam. V1 adds no signatures, nonces, replay controls, or separate origin-verification protocol.

The [minimal host-composer page](examples/host-composer.html) demonstrates the handshake, text send, same-correlation retry and ready/unavailable handling. It is a source example, not an exercised native app or live service. `npm run example` serves it locally at `/host-composer.html`; the Vite server and bridge remain loopback-only and development-only.

`renderMessage` receives the intact canonical record and its stable key, session, default renderer, and copy operation. Return `undefined` for the default. For a human `role=user` row, an exact `sender=user:<principalKey>` match labels it “You”; a missing or different sender leaves it visible as “User” without inferring identity. Explicit agent, process, substrate, marker, and batch-carrier records remain hidden. Missing reply provenance does not hide a provisional reply while older history loads; authoritative evidence can still exclude replies to nonhuman activity. Recorded transitions are separate canonical entries, ordered with messages and never inferred from message text or current session settings; transition bubbles are hidden. Attachment metadata is displayed as text; no attachment action is promised. Default message bodies support headings, emphasis, lists, links, inline and block code, quotes, and tables. Markdown image links show inline thumbnails that open an enlarged view; unavailable images show a broken-image placeholder. Raw HTML is not activated, and wide code or tables scroll within their bubble.

## Conversation and send behavior

The runtime reads the selected session through the endpoint Chat uses, then waits for selected-session change subscription readiness before reading the bounded newest tail. It publishes a candidate only if the host transport proves the elected target's snapshot/notice coverage rule. Newer row versions win; canonical identity prevents duplicate rows. The viewport opens at the newest end, and reaching the oldest loaded edge passes the opaque `oldestCursor` unchanged as `before`. The reading anchor is preserved when earlier rows are prepended, including pages with no displayable human exchange. Agent context resets, including changes to `clearedThroughSeq`, never filter retained human history. Authoritative turn/trigger data determines which human prompts and selected-agent replies appear; other agents and substrate notices stay hidden without being removed from canonical state. Replies with incomplete provenance remain visible until loaded history proves they came from nonhuman activity.

On disconnect or change-stream doubt, the runtime marks the view stale and rebuilds from a fresh tail and fresh older pages. Wake and unknown event kinds still consume stream sequence but do not force a rebuild or reject snapshot coverage. Late work from a disposed session or changed principal is discarded. It does not use Firehose as token streaming or replay.

Sending uses the Gateway's REST `/agent/dispatch` `post` verb through the host's authorized fetch. Each submission has a stable `c_` client ID, selected session, device identity, and unchanged content. An ack means post acceptance, not turn completion. The runtime keeps pending, accepted, refused, and uncertain outcomes distinct and reconciles accepted sends against canonical rows by session/device/client ID. An uncertain retry first rebuilds/querys the canonical slice, then reuses the exact submission only when the same device and target deduplication capability are established. Absence from a bounded tail is never treated as proof of nonacceptance. The composer remains editable during stale refresh while Send waits for current history; failed or uncertain submissions remain in their own bubbles with retry and restore actions.

If a history response makes the target unsupported, the component blocks new sends and retries but retains local submissions for the same principal; an interrupted pending send becomes uncertain, while a known accepted outcome stays accepted. Principal change or authorization loss clears that data.

## Evidence and limits

The automated tests use controlled synthetic transports, source-shaped wire frames, and DOM fixtures. They cover readiness ordering, snapshot overlap, provenance and trigger reads, paging across resets and switches, reconnect, retries, target/principal changes, safe Markdown, hidden-only paging, focus/caret/draft retention, popup access and disposal. Fixture checks exercise only their declared behavior and do not establish acceptance of a deployed browser journey. Any live history, live-change or authorized human-send observation remains separate evidence.

The example does not provide session discovery, token persistence, attachment upload/download, or token streaming. Attachment metadata remains readable. An ack confirms gateway acceptance, not completion of the agent's turn.

All application source and fixture content here was authored for this repository. No T3 Code or production T3 Chat source, assets, or runtime were copied. Dependency/license details are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

When an agent is running a turn, Send opens a menu with **Steer Current Turn** and
**Queue**. Queue uses the regular send path; its message shows **Queued** until
typed turn provenance associates that message with a started turn. On connections
without live steering (including gateways that omit the capability, and harnesses
that cannot steer the complete attachment-bearing message), the first item explicitly says **Stop then send** and uses
the existing stop operation before submitting. A failed stop leaves the draft in
place. The stop control on the active reply caption continues to work independently.

Live steering reads `capabilities.steerCurrentRun.supported`,
`capabilities.steerCurrentRun.attachmentsSupported`, and `run.turnSeq` from session
status, then posts `steer_current_run` to session control using the regular message
identity and attachment references. A definite refusal restores text through the
existing send recovery path. An unconfirmed result reads the canonical transcript;
Check and retry on an unconfirmed steer performs readback without sending again.
It never automatically stops the turn or queues an unconfirmed message.
