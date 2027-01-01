# Host adapter contract

`createTightbeamAdapter(transport, profile)` has no React or DOM dependency. `adapter.open(sessionKey)` returns a runtime with immutable snapshots, `subscribe`, `loadOlder`, `send`, `retrySend`, `rebuild`, and `dispose`. A host can test this boundary without mounting a component. The supplied `ChatTransport` is a semantic boundary: it decodes an elected backend's wire frames into canonical records while the host owns credentials and authenticated connection setup. The browser transport validates the responses and connections Chat uses. It does not gate on release version, build number, source stamp, or protocol metadata. See the [Gateway wire profile](public-019-profile.md) for endpoint and event details.

The browser profile declares the eight capabilities its transport implements, including authoritative turn provenance. `inspectTarget` returns that stable backend profile without probing release metadata. Chat validates each REST response and Firehose frame when it uses that endpoint or connection, and surfaces the operation's actual error. Transcript recovery establishes a fresh Firehose subscription and history snapshot. The Firehose subscription itself negotiates protocol 2. The shipped fixture profile is identified as `fixture:local-memory-v1`; it is usable only with the local synthetic transport.

`openChanges` resolves only after approved human authentication and a selected-session, protocol-2 `subscription_ready`. The public transport filters one selected-session connection for `message.created`, `transition.recorded`, `session.`, `turn.started`, and `turn.ended` notices, and adds a `rail.denied` subscription on that same connection filtered by the selected session principal. It sends canonical notices through `onNotice` and reports disconnect, missed heartbeat, sequence doubt, overflow, or revocation through `onDoubt`. The host's decoder maps exact wire resource identities, versions and supported notices into `ChangeNotice`; it must not fabricate transition entries from free text or duplicate canonical markers from a transition-only event. Unknown event kinds are ignored after the transport accounts for their sequence; only actual connection or continuity doubt requests recovery. `readTail` returns a bounded newest slice in chronological order. `readOlder` accepts the opaque cursor verbatim and returns the exclusive preceding slice. Both expose authorized retained **human** history, regardless of agent-context boundaries, including pre-reset rows and recorded switches. Rule-denial observations are live-only until the Gateway history capability is served and accepted; Chat keeps an observed denial across reconnect but neither recovers missed denials nor claims reload persistence.

`proveCoverage` is the target-specific consistency proof that a session/tail snapshot and the finite notices buffered after subscription readiness form a closed candidate. It must reject missing or ambiguous coverage. The browser profile relies on selected-session subscription readiness before REST reads, retained append-only transcript rows, and versioned notices. Session and turn records update their local state without rebuilding the transcript. Wake and unknown event kinds still participate in transport sequencing but do not trigger reads, reject coverage, or rebuild the snapshot. Active-turn captions use only turn records delivered on the current live subscription; no turn, trigger-message, or origin-name read is made to build them. The caption clears when freshness is lost and returns only when the healthy subscription delivers another turn record. Chat enables tool-call display automatically when the optional stream and history are supported; the conversation surface has no Tool calls switch. Integrations can still disable tool calls through the runtime API, in which case Chat performs no tool-call subscription or history read. If the history route is unavailable, Chat keeps the conversation usable and does not show a tool-history warning for that unsupported route. This overlap proof is not a server watermark or durable replay promise. Returning `true` without evidence is valid only for the single-process in-memory fixture.

Canonical message records retain ID, session, sequence, row version, role, sender, content, optional `messageType`, attachments, client/device correlation, and a `raw` copy of all supplied metadata/provenance. Turn records are consumed only from supported live notices for active captions; the renderer does not perform exact turn, trigger-message, or origin-name REST lookups. Transition records come from canonical marker messages and retain their actual identity, order, and changed harness/model details. The transport must document the exact source projection and its ordering across pages. A `clearedThroughSeq` agent boundary is never a lower visibility bound or a deletion notice. Only a verified canonical delete with a row version removes a row.

`sendHuman` posts through `/agent/dispatch` with the configured Chat user in top-level `asUser` and the target in `sessionKey`. When available, `params.submitter` carries the self-asserted human `identity` and `displayName`; either field may be `null`, and Chat omits the object when neither is available. A tailnet login is used only when supplied by the hosting request, and the display name falls back to the device's remembered Chat setting. Neither field is derived from the target session or deployment principal, and neither grants access. A recorded or duplicate response names the stored row by `messageId`; the response must also echo the session, device label and client ID. Its host implementation preserves session/device/client ID/content/attachments for server deduplication, retains refusal codes, and never turns an uncertain outcome into a fresh ID automatically. The runtime reconciles a canonical row only when the send identity and attachment metadata match, and after acknowledgement requires the row ID to match the returned `messageId`. Human sends and read-marker writes use the existing server-owned Gateway credential. A target without a configured Chat user sends neither request. There is no WebSocket send path.

Canonical human-message history may retain the same optional `submitter` object. Chat uses its canonical `displayName` on human prompt bubbles when the host passes `submitterAttributionEnabled` and the conversation holds prompts from more than one submitter, and displays the generic “You” label when no canonical display name is present. The metadata is descriptive only.

The conversation surface invokes `markReadPosition` for the selected conversation when it opens and becomes ready, when Chat accepts the configured Chat user's send (regardless of its later outcome) or that user requests a retry, when the user manually scrolls (including tapping jump to latest), and when the visible page returns with that conversation selected. Automatic scrolling, passive replies, hidden-page activity, rejected sends, and local settings do not trigger a marker attempt. Each attempt uses the newest canonical message and the scope key `<exact full session key>:session-read-position`. The marker transport reads and conditionally writes that exact scope key, preserving its numeric forward-only position after conflicts. It stays unavailable unless the host declares the configured Chat user and the current principal matches that user. Marker writes use the same server-owned Gateway credential as other Chat REST requests; Chat does not provision or infer credentials. Targets without a configured user keep conversation loading and interaction behavior unchanged.

The historical source comparisons in this repository document how the wire mapping evolved; they do not define a minimum release identity. Synthetic tests and simulated browser traffic do not establish compatibility with a released Gateway. That evidence requires real responses from the version under test in an isolated environment. Deployed-host browser acceptance remains separate.

Unless `CHAT_WORK_ITEM_PILLS=0`, the transport's optional `workItemPills` member supplies the reads and the change connection for work item pills. The strip paints from `readFiledWorkItems` alone, one bounded list read per loaded record-events page, after each item's change subscription is confirmed (or 1.5 seconds). A change notice is never state: it marks one pill as past, and only pills in view are read again, 5 quiet seconds later and at most once every 2 minutes per item; more than 3 at once repeat the one list read. The ring goes on when a read confirms a running turn on that item and off when every confirmed turn is read as ended, with a check every 10 minutes. Assignment-linked turn notices also reach closed pills: a start uses the existing activity aggregate to confirm open-assignment activity, and an end retires that turn from the visible ring without opening the details sheet. The sheet retains its own assignment reads; notices alone never establish a running start. Root assignment-turn notices that arrive before the first list answer are reconciled with that answer’s activity support, including ends that precede a stale running snapshot. Newly filed items request activity on their initial item read; a Gateway that refuses that optional filter falls back to the plain title read. Only the root work-item subscription can route linked turns to the strip, so late copies from a removed sheet subscription do not trigger strip reads. A lost connection or a sequence gap marks every pill and drops every ring until the connection returns and the list read repeats. That list read is at most one in 2 minutes and only while a pill is in view; it may include an item read on its own within the last 2 minutes, because a reconnect needs it. Items filed while the page is open are read when the first has waited 5 seconds, together with any others filed by then, which have waited less; more than 3 are one list read. A turn that starts before a new item's first read answers is kept and read once its pill is in view. A tap on an open item reads that item, its open cards, the reader's own open questions and the waits of its agents, following at most 6 items and 6 cards and making at most 30 Gateway reads; at the cap the sheet keeps what it found and says it stopped. Counted on a released 0.1.16 Gateway: 3 reads for a question on an item no agent holds, 14 for an item with six cards and two agents waiting on a timer, 23 to 24 for a three-item chain from an item with six cards. With one agent and one card, the tests count 6 for a plain timer and 13 for a three-item chain. Each agent, card, wait and item is read once per tap; finished work that has not changed is shown without a read. While a tap's dialog on open work stays open, and the transport offers `readAssignment`, `readQuestion` and `readSession` with a connection that has `subscribe`, it keeps showing the latest it can read, with no change to how it looks. It adds one subscription for that item (assignment, wake and question classes) before its tap read, and one per agent it shows (at most 6), within the connection's cap of 100; the strip's pills come first, and the dialog gives up its last subscriptions when the strip needs room. A notice is matched by its references to a card, wait, question, turn or agent the dialog shows, or to one of its cards, and causes at most one read of that one record, by key, 250 ms after the first notice for it; anything else is read nothing. An answer is used only while the dialog is open on the same subscription, and never over a newer row; a failed read changes nothing shown. What notices cannot keep correct (waits without a work item reference, card closes and reopens, questions answered elsewhere, what an agent does next, agents who joined, agents without a subscription, and missed notices) is covered by repeating the tap read every 30 seconds while the dialog is open and the page is shown, and once after a reconnect or `reload_required`, after the subscriptions are confirmed again. A wait or item a notice already read in that cycle is taken from that read. A failed cycle keeps what is shown and is tried again on the next one. Nothing is read while the page is hidden or after the dialog closes; on showing again, a cycle that fell due runs at once. Replacing `readFiledWorkItems` replaces the coverage of the strip without changing anything else.

## Decision pills and history

The browser adapter lists the signed-in person's decision requests across conversations
at `/__chat/api/decision-requests`, and reads or submits one at
`/__chat/api/decision-requests/:id`. These routes reuse the gateway's
`decision-requests` (`status: all`), `decision-request`, `answer`, `operator-rule`
and `rule` operations under the existing user identity. Agent-to-agent requests
are excluded. The conversation-scoped routes remain available for existing clients.
Requests without an asking conversation use the same direct read and answer route.

Open requests are scoped to the selected agent and its transitive descendants.
Scope starts from the original `raiserSessionKey`; transferring current custody
does not establish a filing or descendant relationship. Answer attribution and
history also stay with that original raiser.
`GET /__chat/api/decision-request-agents` projects the existing user-scoped Gateway
`inspect` read into session keys, names and real `currentParent`/`spawnedBy` edges.
An explicit null parent is preserved. When inspect omits a retired agent,
the authenticated session-detail read recovers its original `spawnedBy` edge;
these reads share the name-lookup cache and work across retired intermediate
agents. The detail API does not expose real current-parent history for retired
agents, so a relationship supported only by a historical reparent and absent
from the original spawn chain cannot be established by these reads. Chat does
not infer it from a custody transfer or synthetic topology fallback. `topologyParent` is never used because it
can synthesize a Main relationship for agents that Main did not spawn. The graph
is shared by ancestry and name lookups for the current hook lifetime and refreshed
on reconnect, spawn and retirement notices. Those notices only re-evaluate
held open rows against the graph; routine session updates do not trigger reads. Transient failures retry without removing cards
already shown. Names use the cached graph or a shared, soft session-detail lookup, retaining the
request's name on failure. An unavailable graph does not block the chat's own
requests: independent rows finish loading before failed scope checks retry. A
failed graph read is shared for that reconciliation cycle, then retried after
reconnect.

A request linked to work created in this chat also supplies local scope. The
adapter checks the existing `filed-work-items?ids=...` route, whose Gateway read
filters by `createdBySession`, independently of loaded transcript pages. Requests
linked through an assignment recover that work link through the existing
user-authorized assignment read. Repeated links share a cached check. Live
`session_record_event.created` notices for this conversation invalidate that
filing evidence only for open requests linked to that event’s work item; other
record events do not trigger reads. Decision lifecycle notices reread the request. Global Firehose
receipt alone never establishes scope. A request filed directly by this chat's
agent is covered by its raiser session key. Conversation-scoped custom transports
(`global` absent or false) retain all their open rows without adopting either
optional scope method. Global custom transports can implement `isInAgentTree`
and `isFiledInChat`.

In-scope open requests lead the existing scrolling work strip, sharing its fold toggle and
count. The rust question-mark pill opens a sheet with conciseAsk (or a shortened
question), choices, supported Other/written answers and expandable Request details.
Waiting on you work pills retain their existing behavior. Hosts without the work
strip retain inline request cards.

The gateway decision record is the history source: resolved answers render once per
request ID as an ordinary question-and-answer user bubble in the original
raiserSessionKey conversation, at answeredAt or ruledAt. Requests without a
conversation do not create a transcript entry in whichever chat happens to be open.
Withdrawals remove the pill without an answer entry. Firehose decision changes and
reconnect hydration reread these same records; Chat does not send a second message
or create a new agent turn to record the answer.

## Tuner decision pills

`GET /__chat/api/tuner/decision-pills` (optional configured `gateway` selector)
returns the configured Chat user's visible decision-pill sessions:

```json
{"items":[{"sessionKey":"<full session key>","color":{"token":"accent","light":"#A3553E","dark":"#E07A5F"}}]}
```

Each session appears once, only while Chat would display at least one open DR
pill there. Scope includes the original raiser, real transitive descendants,
and work filed by that chat, with the same user targeting, assignment-to-work
resolution and retired-parent fallback as Chat. When work-item pills are disabled,
`items` is empty. All currently displayed decision states use the Chat accent;
clients should use the returned color rather than infer one from a DR status.
The projection hydrates each open request from its detail, as Chat does, because Gateway list summaries can omit the original raiser session. It walks each request’s ancestor chain once and reads each linked work item once for its filing session, rather than querying every chat for every request. There is no separate persisted attention state. Refresh replaces the snapshot,
so removal restores ordinary reply/read behavior.

Use the existing protocol-2 `/__chat/api/tuner/changes` WebSocket and subscribe
to `decision_request.` and the exact `decision_request.changed` class (the
Gateway requires an exact match for scoped lifecycle notices), plus
`session.spawned`, `session.retired`, and `session_record_event.created`.
Re-read this snapshot on subscription readiness/reconnect, decision changes,
spawn/retirement, and `work_item.filed` record events. These are existing Gateway
change classes, not a new synthetic class. The route uses the same configured
user and Gateway authentication as the other Tuner reads.

Replies includes these sessions even when selected or already read, and the
existing dot uses `color.light` or `color.dark` for the current appearance.
Multiple DRs or an unread reply produce one row. A waiting chat keeps its spinner around the decision dot. Once no pill remains, normal
unread and waiting rules determine membership. Recent is unchanged.
