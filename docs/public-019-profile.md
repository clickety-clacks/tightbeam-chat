# Gateway wire profile

The wire mapping was initially compared with two earlier source snapshots ([first](https://github.com/clickety-clacks/tightbeam/tree/0198c918dbd86861297aca19e7c3dc583943bbac), [later](https://github.com/clickety-clacks/tightbeam/tree/8433d22fdf86027d62a34e9923501775225813ad)). Those comparisons are historical references, not a compatibility floor or runtime release gate. Chat does not use `/version` to decide whether to load; it checks the actual REST envelopes and fields it consumes, and the authenticated Firehose and human WebSocket exchanges. The Firehose subscription uses protocol 2. The observed release identity is not used to decide compatibility.

- [`router.ex`](https://github.com/clickety-clacks/tightbeam/blob/8433d22fdf86027d62a34e9923501775225813ad/lib/tightbeam/wire/router.ex) exposes session detail and bounded message history used to open and page a conversation. The client does not call exact turn/message, or role-detail routes to assemble transcript rows. Active captions use canonical turn records from history and supported `turn.started` and `turn.ended` notices, with generic session activity as a fallback while details are unavailable.
- [`router.ex`](https://github.com/clickety-clacks/tightbeam/blob/8433d22fdf86027d62a34e9923501775225813ad/lib/tightbeam/wire/router.ex) exposes `GET /api/sessions/:sessionKey` and `/api/sessions/:sessionKey/messages?limit=50&tail=true`. The transcript collection has `items` and `page.oldestCursor`/`hasMoreBefore`. History uses opaque `before` cursors unchanged. The newest bounded slice is emitted in ascending order, displayed chronologically with the viewport at its newest end. Upward scrolling loads earlier rows without treating an agent context reset as a visibility cutoff.
- [`state_resources.ex`](https://github.com/clickety-clacks/tightbeam/blob/8433d22fdf86027d62a34e9923501775225813ad/lib/tightbeam/state_resources.ex) emits stored `marker: {kind, from, to}` on marker rows. `harness-switch`, `model-retune`, and `session-restart` remain ordered canonical transitions. Chat receives them as canonical message rows and renders their short transition summaries in sequence. Raw message metadata remains available to the host renderer.
- [`change_socket.ex`](https://github.com/clickety-clacks/tightbeam/blob/8433d22fdf86027d62a34e9923501775225813ad/lib/tightbeam/wire/change_socket.ex) authenticates `/ws/changes?protocolVersion=2`, then completes selected-session subscription before `subscription_ready`. The runtime waits for readiness before REST reads and merges buffered versioned notices with retained rows. Its transcript connection filters `message.created`, `transition.recorded`, `session.`, `turn.started`, and `turn.ended` for the selected session, with a separate `rail.denied` subscription filtered by the acting principal `session:<selected key>`; transition markers arrive as canonical message rows. Session and turn notices update local state without rebuilding the transcript, and active captions use canonical turn history and records delivered on the current subscription. Rule-denial lines are live-only until Gateway history is served and accepted. Wake and unknown event kinds still consume sequence but do not cause extra reads, reject snapshot coverage, or replace the transcript snapshot. Chat automatically displays tool calls when the optional stream and history are supported, without a Tool calls switch in the conversation surface. An integration can disable them through the runtime API, which stops the tool-call subscription and history reads; if tool-call history is unsupported by the Gateway, Chat keeps the conversation usable without a tool-history warning. This client overlap is not a server snapshot watermark or durable event replay. Sequence gaps, disconnects, and missing heartbeats trigger a fresh subscription and REST rebuild.
- Human sends use `POST /agent/dispatch` with the configured Chat user in `asUser`, preserving the sender label, client message ID, content and attachments for deduplication. Chat may also include `params.submitter={identity,displayName}`; the object is omitted if neither field is available, and either field may be `null`. The login is used only when supplied by the hosting request; the display name uses a supplied hosting name or the remembered device setting. Canonical history retains this optional self-asserted attribution, which Chat displays on human prompt bubbles when present and otherwise labels “You.” Recorded and duplicate responses name the stored message ID. Chat does not use the Gateway's `/ws` socket; the changes feed remains on `/ws/changes?protocolVersion=2`. REST human send needs Gateway 0.1.16 or later; Gateway 0.1.16 drops `submitter`, which Gateway 0.1.17 keeps.

Read markers are optional and require a configured Chat user plus an advertised marker route. Chat reads `GET /api/read-markers/:scope_key` as that user, encoding the complete scope key as one path segment, then dispatches `read-marker-set` with the value read as `expectedCurrent`. The write includes the configured user in `asUser` and uses the Gateway CLI credential, which Gateway 0.1.17 and later accept; Gateway 0.1.16 refuses it, and Chat treats that as unsupported. It rereads after `read_marker_conflict` and writes only if the message sequence is numerically greater. Older Gateways without the marker routes remain usable; the unsupported response ends the optional write without affecting the conversation.

The browser host keeps credentials in memory, sends REST bearer headers and WebSocket auth frames, and checks device/principal identity. It does not treat human replay as canonical history. Its local server forwards selected read routes and WebSocket frames without requiring gateway CORS support; it is a loopback development bridge, not a deployment server.

The surface presents only source-proven human messages and selected-agent replies. A mixed notification batch shows human member content only; non-human payload and the batch wrapper remain hidden, while the original canonical record remains available to reconciliation. Safe Markdown supplies readable headings, emphasis, lists, links, inline and block code, quotes, and tables without activating raw HTML. Tests cover source-shaped responses and browser interaction with a **simulated** gateway; they do not establish acceptance against a live gateway. Production hosting, token persistence, attachment operations, and token streaming are outside this example.

## Stopping a turn

The active indicator includes a Stop turn button. Missing trigger details use an
Other activity caption; an unknown batch size still shows Processing message batch.
A session reporting running activity also keeps a generic indicator while turn
details load.

Chat forwards the existing Gateway `cancel` verb through `POST /agent/dispatch`
with the selected session and the configured acting principal. The composer stays
available while Stopping… is shown. A successful result shows Stopped; a queued
turn can immediately show its own active indicator. A failure leaves the conversation
usable and displays the returned error.

The Gateway confirms cancellation of its turn independently from stopping the
external harness. A successful cancellation with a diagnostic displays “Turn
stopped. The external tool or process may still be running.” It does not claim
that external work ended.

The lasting Turn stopped line uses canonical canceled turn records and their
message/reply links, rather than assigning the outcome to whichever prompt is
currently active. The runtime retains live canceled records and paginates canonical turn history
independently of the optional turn-event feed, restoring stopped markers after a
reconnect. Restored records remain available as older transcript pages load;
those pages display independently of the optional history read. Transient stop feedback clears
when subsequent work starts. A warning is attached to a canceled turn only when
a matching live lifecycle observation establishes its association; otherwise it
remains visible without attributing it to an arbitrary historical reply. Each
stop attempt retains its own unresolved warning, so stopping a later turn cannot
settle an earlier unattributed result. No gateway deployment is required.
