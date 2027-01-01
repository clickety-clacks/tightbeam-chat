# Private Chat server releases

## Release contents

A `vMAJOR.MINOR.PATCH` tag runs the Chat checks, builds the browser application and packages a deployable server release. The published GitHub Release contains:

- `tightbeam-chat-<tag>.tar.gz`, with the browser assets, persistent server, checksum-verifying updater, hourly release watcher, Chat service and watcher units, license and dependency notices;
- `SHA256SUMS`, which records the bundle checksum; and
- `release-provenance.json`, which records the tag, exact source commit, asset name, checksum, build tool versions and the two release statements.

The packaged `release.json` records supported Gateway versions. `GET /__chat/version` returns that compatibility list alongside the Chat tag and source commit.

## Support window and release statements

Chat supports the current Tightbeam release and the one before it. Outside that window Chat relies on its runtime capability checks to degrade gracefully: a missing route or field is treated as unavailable.

Each entry's `items` in `src/release-notes.json` are what readers see in What's new and Settings > Release notes. An item may carry `platforms`, a list of where it is shown:

- `"chat"`: the root page, including when a native app such as Tuner hosts it.
- `"tuner-web"`: Tuner on the web at `/tuner`, never inside a native app.

Leave `platforms` out to show the item everywhere, for example:

```json
{ "title": "Tuner catches up with less reading", "description": "...", "platforms": ["tuner-web"] }
```

What's new does not open for a release with no items for that page. The root page and `/tuner` each remember the last version whose notes were closed there. The release checks ignore the field.

Each tagged version also states two fields, and the release body carries them:

- `compatibleTightbeam`: the Tightbeam versions verified with this build, for example `["0.1.15", "0.1.16"]`. It must match the versions the package declares as supported, and the tag workflow proves it: it finds the support window in the public Tightbeam releases (the release marked latest, and the newest published build of the version numbered below it), downloads each Linux package, and runs the packaged Chat against it in headless Chrome with a stand-in model: sign-in and load, send and receive, reconnect across a Gateway restart, and paging to older history. No draft is staged unless every version passes and the notes and package claim exactly those versions. Each version gets one retry. Attachments, upgrading an existing installation, macOS and embedded hosts are not covered.
- `breakingChanges`: `"none"`, or a list of sentences.

The reviewer of the release notes then confirms the breaking-changes section in a commit of their own on the same pull request, adding to that version's entry:

```json
"breakingChangesReview": { "reviewer": "<role>", "commit": "<full SHA of the reviewed head>", "result": "confirmed" }
```

The tag job refuses to stage a draft unless that commit is part of the tag and the tag differs from it by nothing but this field, so any later change needs a new confirmation. It records who confirmed; the repository's single account cannot prove it. Merge the pull request with a merge commit while nothing else has landed: a squash or rebase merge drops the reviewed commit, and other changes on `main` void the confirmation. In either case confirm the landed commit in a follow-up pull request that changes only this field.

The tag job also fails when either field is missing. Compared with the previous release tag, it also requires `breakingChanges` to name each of these: the oldest supported Tightbeam rising (name the version dropped), a `CHAT_` setting or `/__chat/` route removed or renamed, a browser storage key removed or renamed, or a stored value changing format. Stored values are held in `scripts/chat-storage-contract.json`; a test checks that the build still reads and writes each one. A previous tag from before that file is compared with the values v0.1.114 stored. The installed updater also refuses a published release after v0.1.114 whose notes do not end with the two lines the packaging script writes, `Compatible with Tightbeam: <versions>` and then `Breaking changes: <none, or the sentences on one line>`, with nothing after them. A release body edited by hand must keep them last. This protects only an installation that already runs a release containing that check: the watcher runs the installed updater and looks only at the latest release, so an installation still on an older release, or one that skipped the first guarded release, installs an unstated one. Where the protection is relied on, confirm the installed release includes it. It does not stop such a release being published, or show that anyone reviewed it. Settings, routes and keys are read from source with comments removed, so the comparison cannot see a handler that stops working while its name remains, or a change of meaning under unchanged names. It only checks that each change is named, not what the sentence says about it; the reviewer's confirmation of the exact commit is what judges that.

The tag workflow creates a draft and uploads the complete asset set, then stops. Its summary and the draft notes show the exact source commit, package name and SHA-256. Check the package against that checksum, then publish the draft. Releases need no human approval; see [AGENTS.md](../AGENTS.md). The updater accepts only published releases, so the draft is retained for review without becoming available for automatic installation. No npm package is published.

Before the draft is staged, the tag workflow runs the packaged Chat against each Tightbeam release in the support window, currently 0.1.17 and 0.1.18, each on its own scratch organization with a stand-in model and headless Chrome. `scripts/compat/run.mjs` covers sign-in and load, send and receive, reconnect across a Gateway restart, and paging to older history. `scripts/compat/tuner.mjs` is the end-to-end check of Tuner on the web: it checks that Chat at the root is unchanged and covers the agent tree, Spotlight, Replies and clearing them from another device, and chats with an open decision-request pill staying in Replies with a dot matching the pill. `scripts/compat/thumbs.mjs` is the end-to-end check of thumbs on an agent's messages: where they are at wide and phone widths, what the agent is given (also for an older message, a changed answer and a busy agent), and what the conversation shows before and after a reload. `scripts/compat/scroll.mjs` is the end-to-end check that scrolling up from the newest message in small steps is not undone, in Chat's own page and with a host's composer, and that the view still follows new messages. Each script gets one retry per version, and the job also fails if any script reached the decoy session the workflow places above their working directory. The results, logs and screenshots are kept as the workflow's `compat-<version>` artifacts. If any of these fail, no draft is staged. They do not cover native apps or physical devices.

## Server configuration

The server binds only to `127.0.0.1:4178`. To make it reachable from a browser, a deployment must provide private HTTPS ingress to that listener and forward the Chat browser assets plus same-origin authenticated HTTP and WebSocket requests under `/__chat/`. The existing `/gateway/` bridge remains available for its supported public-client flow. The development Vite server remains loopback-only and is not a production serving option. This source package does not configure an ingress proxy, certificate, DNS name or firewall, or establish a usable private server address.

Create `~/.config/tightbeam-chat/server.env` for the Chat service with nonsecret deployment values:

```sh
CHAT_PUBLIC_ORIGIN=https://chat.example
CHAT_DEFAULT_GATEWAY_ORIGIN=https://gateway.example
CHAT_DEFAULT_PRINCIPAL_KEY=example-user
CHAT_DEFAULT_SESSION_KEY=agent:example:main
```

The default gateway must be an HTTP(S) origin, and the principal and session identify the configured Chat owner and opaque session key. The principal also identifies the Chat operator for read-marker access; when it is unset, marker support is unavailable. Human-turn classification uses the Gateway trigger and its user-origin field, so it needs no separate Chat setting. These values are not credentials. `/chat-config.json` returns the configured target without caching so the page can resolve its root at runtime; it also returns a stable nonsecret device identifier used by the server bridge. The route copies supplied `Tailscale-User-Login` and `Tailscale-User-Name` request headers into optional submitter attribution fields, sets an unsupplied member to `null`, and omits the object when neither header is present so the browser can use its remembered-name fallback. A missing or invalid target is reported by the page. Tokens and other credentials never belong in this file or a link.

For Gateway requests, the Chat server reads each provisioned `gateway.json` descriptor inside the server process. To provision more than one Gateway, set `CHAT_GATEWAY_MAP_FILE` to a deployment-owned JSON file with this shape:

```json
{
  "version": 1,
  "gateways": [
    {
      "origin": "https://gateway.example",
      "baseDir": "/srv/tightbeam/gateway-a",
      "aliases": ["https://gateway-alias.example"]
    }
  ]
}
```

Each `baseDir` points to a separately provisioned Gateway base containing its owner-private `gateway.json`. Origins and aliases must be HTTP(S) origins with no credentials, path beyond `/`, query or fragment. The server canonicalizes each origin, rejects invalid or duplicate canonical keys, and requires `CHAT_DEFAULT_GATEWAY_ORIGIN` to resolve to an origin or explicit alias in the map. The descriptor endpoint must match the entry's origin or one of its explicit aliases; host-name similarity is never used to select a Gateway. A missing or unreadable descriptor, missing token, invalid endpoint or endpoint mismatch leaves only that mapped Gateway unavailable. An invalid supplied map fails closed and does not fall back to the single-descriptor configuration.

When `CHAT_GATEWAY_MAP_FILE` is absent, the server preserves the single-Gateway configuration: it reads the descriptor under the base directory selected by `TIGHTBEAM_BASE_DIR`, then `TIGHTBEAM_HOME`, then `$HOME/.tightbeam`, and requires its provisioned endpoint to exactly match `CHAT_DEFAULT_GATEWAY_ORIGIN`. The server does not search `.tightbeam-session`, use `TIGHTBEAM_URL`/`TIGHTBEAM_TOKEN`, or read a token from `server.env`. The service must already run with access to the owner-private descriptors; do not copy their tokens or weaken their file permissions.

Human sends and `read-marker-set` go through the Gateway's REST `/agent/dispatch` with the Gateway CLI credential from the provisioned `gateway.json`, and each dispatch names the configured Chat user with `asUser`. Chat does not use the Gateway's `/ws` socket and has no `/__chat/ws` route. REST human send needs Gateway 0.1.16 or later. Marker writes with that credential, and sender names on prompts, need Gateway 0.1.17 or later: Gateway 0.1.16 refuses the marker write, which Chat treats as marker support being unavailable, and drops the sender name. If the configured Chat user is unset, Chat does not advertise marker support. Marker reads also use the Gateway CLI credential from `gateway.json`.

When a person's session fails its first turn because the Gateway refused the role's first model, Chat can offer them another model on that failed turn. This needs a Gateway that lets the signed-in person switch their own session's model, which Chat detects through the `userModelSwitch` feature in the Gateway's `/version` reply. Chat reads the failed session's status as the person through `GET /__chat/api/session-status/<session key>` (forwarded to the Gateway's `GET /api/session-status` with `asUser`, and reduced to `lastTurnError`, `harness`, `model` and `roleModelChoices`). A chosen model goes through the existing `/__chat/agent/dispatch` route as the fixed `set_model_choice` verb, which the server checks and sends once to the Gateway as `tune` (`set_model` or `set_harness`) for that session, with `asUser` set to the person, using the existing Gateway credential. Only when the Gateway answers `ok: true` does the browser post the original prompt again, once, as a new message. Until the Gateway advertises the feature, the refused turn shows the role's other models with the note “Model switching is not available on this Gateway yet.” and no controls; when the Gateway does not return the status to Chat, the failed turn is unchanged. There is no setting for this.

The configured default and a complete valid link both preserve the link's exact Gateway origin and session. The server selects only the descriptor mapped to that canonical origin, uses the configured owner identity, and leaves authorization to the Gateway. A link to an unmapped or unavailable Gateway remains visibly selected but unavailable; the page offers an explicit route back to the configured conversation and never silently substitutes it. The map path, base directories and descriptor contents are server-only: they are not returned by `/chat-config.json` or exposed to the browser. The browser receives only the nonsecret default target and sends the selected Gateway origin to the same-origin Chat bridge.

The unit file is `packaging/tightbeam-chat.service`. It supervises only `tightbeam-chat.service` in the user service manager and reads the environment file above. The service account's user manager must be configured to stay active without an interactive login for the server to remain available. The updater does not alter account, manager, gateway or ingress configuration.

## Updating and rollback

For an initial installation, download a published bundle and its `SHA256SUMS`, verify the bundle with `sha256sum -c SHA256SUMS`, and extract it into a temporary directory. Run that verified bundle's updater with Node; the updater fetches the release again and verifies its publication, checksum, provenance, and tag source before staging anything.

The first watcher release needs a specific bootstrap when upgrading from v0.1.1. The installed v0.1.1 updater predates the watcher service and timer paths, so it rejects that archive before activation. Use the updater from the checksum-verified v0.1.2 bundle for this one transition:

```sh
mkdir -p "$HOME/tmp/tightbeam-chat-v0.1.2"
cd "$HOME/tmp/tightbeam-chat-v0.1.2"
curl -fsSLO https://github.com/clickety-clacks/tightbeam-chat/releases/download/v0.1.2/tightbeam-chat-v0.1.2.tar.gz
curl -fsSLO https://github.com/clickety-clacks/tightbeam-chat/releases/download/v0.1.2/SHA256SUMS
sha256sum -c SHA256SUMS
mkdir verified
tar -xzf tightbeam-chat-v0.1.2.tar.gz -C verified
node verified/bin/update-chat-release.mjs install v0.1.2
```

This single install invocation uses the newer updater to verify and stage the published release, activate Chat, and install the watcher units after the served version passes its health check. Do not invoke the v0.1.1 updater for this transition. Once a watcher-capable release is active, use its updater for later updates and rollback:

```sh
node ~/.local/share/tightbeam-chat/current/bin/update-chat-release.mjs install v1.2.3
node ~/.local/share/tightbeam-chat/current/bin/update-chat-release.mjs rollback
```

The updater accepts only a published Chat release with the exact requested version tag, one matching server archive, a matching checksum, and provenance whose source commit resolves from that GitHub tag. It stages a verified version under `~/.local/share/tightbeam-chat/releases`, atomically switches the `current` pointer, restarts only the Chat user service and checks the served tag and source commit. If staging, restart or the served-version check fails, it restores the prior Chat pointer and restarts that version. The first release containing the watcher installs a user-level hourly timer after Chat health passes; later releases keep its existing enabled or disabled state.

The updater and watcher read releases, tags and downloads from `github.com`, not `api.github.com`, whose limit on unauthenticated requests is shared by everyone on one network address. Only installing a release from before `release-provenance.json` carried the release statements (v0.1.115 to v0.1.161) still looks up its release record there.

The watcher looks up the latest published stable Chat tag and delegates installation to the same checksum- and provenance-verifying updater. A failed activation that restores the prior release is held so the timer does not repeatedly activate the same failed tag; a newer release or an explicit operator retry remains available. Rolling back to a release without the watcher disables and removes its timer and service units. The explicit rollback command switches to the last verified Chat version and checks its served identity.

The updater does not change the gateway, other services, credentials, target configuration, HTTPS ingress or public repository refs. It reports only the release identity and failure reason; it does not log target values or authorization headers.

## Verification limits

The checks and local bundle exercise the source, package structure, checksum/provenance handling, bridge routes, staging and rollback. They do not publish a tag or release, configure private HTTPS ingress, start a persistent service, install a release on a deployment host, or establish device/browser reachability. Those facts require a later reviewed and merged source tag and separate delivery evidence.

### Stored activity summaries

The server summarizes loaded agent messages, remedies, readable attest notes,
wake prompts and decision questions. Original text remains visible until a result
arrives and remains available on hover. Fixed activity labels are unchanged.
Library hosts without an `activitySummaries` adapter continue showing originals.

The default model endpoint is `http://127.0.0.1:8080/v1/chat/completions`, with
no model name in the request (the endpoint uses its loaded model). Optional
non-secret environment settings are:

- `CHAT_SUMMARY_ENDPOINT`: an OpenAI-compatible chat-completions URL.
- `CHAT_SUMMARY_MODEL`: model name, omitted by default.
- `CHAT_SUMMARY_TIMEOUT_MS`: whole-attempt timeout, default 60000.
- `CHAT_SUMMARY_CREDENTIAL_FILE`: path to an owner-private file containing an
  endpoint credential. The environment file contains the path, never the key.
- `CHAT_SUMMARY_DATA_DIR`: durable summary directory, default
  `$XDG_DATA_HOME/tightbeam-chat/summaries`, or
  `$HOME/.local/share/tightbeam-chat/summaries` when XDG_DATA_HOME is absent.

Keep the data directory outside release directories and retain it through upgrades
and rollbacks. Exactly one Chat server process owns a directory. Each source key
has an atomically replaced, synced record. A first attempt is durably reserved
before inference. Failures retry after five minutes, then after sixty minutes;
a third failure keeps original text permanently. A restart treats an interrupted
attempt as failed at startup. Pending sources are retained for scheduled retries
without a viewer and removed from the record on success or final failure.
Stored results and final failures never expire or regenerate on model changes.

`POST /__chat/summaries` streams a loaded batch's states as newline-delimited JSON.
Model requests stay server-side. Waiting retries do not animate or poll; a lost
answer stream reopens once, then waits for visibility, network or live-feed
recovery. A model or store outage leaves the rest of Chat usable. The existing
principal-scoped `GET /__chat/api/attests/:id` proxy supplies readable notes;
unreadable notes retain their fixed activity wording.

Source verification with controlled endpoints does not establish the serving
host's model availability, summary quality or real-view acceptance. Those require
separate served evidence before claiming availability.

### Record-event history

Chat reads the selected conversation's `/api/sessions/:session_key/record-events`
collection and subscribes to `session_record_event.created`. Durable event pills
are distinct from tool calls. A loaded notice's exact `recordEventIds` coverage replaces a duplicate event
pill with that notice in the transcript. A reference to a notice not yet loaded
does not by itself remove the event pill. An unavailable event collection
leaves the conversation usable and offers an activity-history retry.

Each event kind starts at the Gateway release that activates it. Earlier events
of that kind remain omitted permanently, including events between staged
releases. An older conversation without those earlier pills is expected; Chat
does not backfill them from message text, tool output, or storage. Work-item filed
and assignment opened are the first stage. Later kinds are retained in the wire
model but are not displayed by this stage.

Titles for filed items come from one bounded read per settled
history load
(`/api/work-items`, always narrowed to the selected session's own filings, at
most 50 rows). Chat's server returns only the few fields it uses. The read
never delays events. Until a title is known, or if the read fails, the fixed
wording stays. An unreadable range leaves its rows, and older rows below it, with
the fixed wording until a later reload reads it.

Unless `CHAT_WORK_ITEM_PILLS=0`, work item pills are on, with their read-only `/__chat/api/pills/` routes and the `/__chat/ws/work-changes` connection, all as the configured Chat user with the provisioned Gateway CLI credential. When it is `0`, none of them exist.

The same routes serve the work item viewer. A work item read carries its plan when the Gateway has one: the steps an agent wrote, the current step, each step's done or failed mark and the confirmations by someone other than the step's agent. Agents in it are kept by session key, for the page to name; a user is only said to be the reader or another person, and no user id reaches the browser. A step that says what would prove it also carries the Gateway's `witness` field, version 1: the step's evidence state, when it was reported and by what kind of author (an agent, a person or a process, and whether that is the reader), and for each thing it asks for its state, the kind of source, a reason, a time and whether its receipt may be opened. Only those named fields are passed. Evidence that is not version 1, or that lacks a field or carries a value outside the version, is passed as `{"unavailable": true}` and shown as unavailable; a step without the field is passed without it. `GET /__chat/api/pills/search?q=<words>[&before=<cursor>]` is one page of a Gateway work item search (`/api/work-items?q=`) as the acting user, with the cursor of the next older page. Gateways without search answer 400 `invalid_filter`; the page then reads `GET /__chat/api/pills/collection[?before=<cursor>]`, one page at a time of the work items the acting user can read, and matches them itself. While results are open the page follows every work item change on its unselected change socket and reads the query again, since a change never says whether the reader can see the item. `GET /work-items/<work item ID>`, optionally with `?step=<step id>`, or the older `/work-item?wi=<work item ID>` address, serves the viewer as a page of its own, reading through these routes.

The work item view adds four reads, each one Gateway read as the acting user. The item's cards (`GET /__chat/api/pills/cards/<work item ID>`) also carry the session key of its delivery owner and, for each assignment, the assignment it was opened under, the one it reviews, the session that opened it, its subject, when it opened and closed, and how it ended (completed, revoked or surrendered). A plan carries every step in progress, in order, and the sessions and assignments the Gateway records with each step, where the Gateway sends them. `GET /__chat/api/pills/record/<work item ID>` returns the request as written, its priority, when it was opened and how many assignments it has; it is read when the reader opens the record. `GET /__chat/api/pills/trace/<work item ID>` returns the item's eight latest recorded events (turns starting and ending, attests with their kind and verdict, wakes set, fired or canceled), each with its time and assignment and nothing else of the Gateway's trace; the Gateway allows it to the item's owner or an administrator, and for other readers the record says the activity could not be read. `GET /__chat/api/pills/last-message/<session key>` returns the last message an agent said in its own chat, at most 600 characters, with its time; it is read for the one agent the reader selects, and again when one of that agent's turns ends while it stays selected.

`GET /__chat/api/pills/witnesses/<work item ID>?stepId=<step id>` returns the newest page of one step's entries in the Gateway's evidence collection (`GET /api/work-items/<work item ID>/witnesses?stepId=<step id>`), one Gateway read as the acting user, and takes no other query. The answer carries the work item version it was read at, whether older entries exist, and for each entry its step, incarnation, expectation, generation, binding version, the version it was recorded at, whether it is the current one, its state and reason, and the access state of its declaration and observation. Where a block is visible and is a review, the declaration adds the verdict asked for and the exact commits, and the observation adds the time, the verdict, the commits reviewed (none where the evidence is incomplete) and the reviewer as a kind, whether it is the reader where the Gateway says, and a session key. Nothing else of an entry is passed: no assignment, no attest, no user id, and neither its manual confirmations nor its artifacts. A withheld or unavailable block is passed as its access state alone. An entry that lacks a field or carries a value outside version 1 is passed as `{"unavailable": true}`; a page whose schema version is not 1 is refused with 502. A Gateway without the collection answers 404, which the page takes as no receipts. It is read when the reader opens a step that asks for evidence, and again when the item is read at a newer version.

The server also serves Tuner, a web page at `/tuner` that lists the configured Chat user's active agents beside the conversation. Its routes are read-only and act as the configured Chat user with the provisioned Gateway CLI credential, like the routes above: `GET /__chat/api/tuner/roster` (the Gateway's `inspect` read, reduced to each active agent's session key, name, parent, archetype, harness, model, effort, host, and `pinnedAccountId`, the provider account it is pinned to or `null`), `GET /__chat/api/tuner/plan-usage` (the Gateway's `/api/accounts` and `/api/capacity` reads, the ones behind `tightbeam accounts list` and `tightbeam capacity`, reduced to what the Apple app's plan-usage view needs: each account's id, harness, host and whether it is serving, and its usage windows, error code and subscription status, without account labels; it answers 404 `plan_usage_unavailable` when the Gateway lacks these reads, has provider accounts turned off, or does not allow them for the acting user), `GET /__chat/api/tuner/read-markers` (the user's read markers, 500 per page, with an optional `after` cursor), `GET /__chat/api/tuner/message-sequences` (each conversation's newest message number) and the `/__chat/api/tuner/changes` connection, which carries the change classes the page subscribes to without selecting a session. The conversation pane uses Chat's existing routes. Tuner clears a conversation from Replies on every device by moving the shared read marker, so that behaviour needs the marker route described above: a configured Chat user. When Chat does not advertise marker support, reading a conversation or dismissing it with the x clears it in that browser only.

`GET /__chat/api/tuner/decision-pills` projects the sessions with visible Chat decision-request pills and their light/dark accent colors. Web Tuner uses this snapshot to include even read or selected chats in Replies with a matching dot; native clients can consume the same route. The existing Tuner changes connection carries decision lifecycle and chat-filing notices for live refresh. See [the route contract](adapter-contract.md#tuner-decision-pills) for the JSON and subscription classes. Disabling work-item pills also empties this projection.

### Inline decision requests

Chat and the conversation pane in Tuner show open decision requests from the selected session. A card stays at its original timestamp when an answer, ruling, withdrawal, or replacement arrives. Open **Details** to see the full question, supporting note and links, and request metadata. Choose a listed option or **Other** to enter your own answer where the request supports free text.

The browser uses the selected Gateway and acting Chat user for these same-origin routes:

- `GET /__chat/api/sessions/:sessionKey/decision-requests` lists open request IDs for that conversation.
- `GET /__chat/api/sessions/:sessionKey/decision-requests/:id` reads a request visible to that user and matches its originating session.
- `POST /__chat/api/sessions/:sessionKey/decision-requests/:id` submits a choice or free-text response. The server reads the request before it maps the submission to the Gateway's `answer`, `operator-rule`, or `rule` dispatch.
- `WS /__chat/ws/decision-changes` follows the acting user's protocol-2 `decision_request.*` notices. Some notices carry a request ID without a session key, so each notice triggers a session-scoped REST read. When the subscription reconnects, Chat reloads open requests and checks its existing open cards for resolutions it missed.
