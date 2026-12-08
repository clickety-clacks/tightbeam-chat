import { useEffect, useMemo, useState } from 'react';
import { TightbeamChat, createPublic019Transport, createSessionModelChoiceTransport, createTightbeamAdapter,
  type TightbeamAdapter } from '../src';
import { createActivitySummaryTransport } from '../src/activitySummaries';
import { actingChatUser, browserHost, chatUserExists, listChatUsers } from './browserHost';
import { resolveEntrySelection, type ConfiguredChatTarget } from './entry';
import { pinnedSearch, readBrowserChatPerson, readPersonLink } from '../src/personLink';

export function HostPage({ defaultTarget, configurationError }: {
  readonly defaultTarget: ConfiguredChatTarget;
  readonly configurationError?: string;
}) {
  const [adapter, setAdapter] = useState<TightbeamAdapter>();
  const [error, setError] = useState('');
  // The acting user a link names when Tightbeam has no such user; Chat never makes one.
  const [missingUser, setMissingUser] = useState<string>();
  // A person from a per-person link stays on the conversation their link was made for.
  const person = readBrowserChatPerson();
  const pinned = pinnedSearch(person);
  // A held link whose address could not be cleaned still selects only its target.
  const link = readPersonLink(window.location.search);
  // A person link that names no complete conversation is reported as invalid, even
  // to a person who already has one; it never replaces their conversation.
  const rejectedLink = link.present && !link.person;
  const resolution = resolveEntrySelection(rejectedLink ? window.location.search
    : pinned ?? (link.person && person ? link.search : window.location.search), defaultTarget);
  const selected = resolution.kind === 'selected' ? resolution.target : undefined;
  const selectionSource = resolution.kind === 'selected' ? resolution.source : undefined;
  const unavailable = resolution.kind === 'unavailable-selection' ? resolution : undefined;
  const configuredConversationHref = selectionSource === 'link' && !pinned ? (window.location.pathname || '/') : undefined;

  useEffect(() => {
    if (!selected) return;
    let current = true;
    setAdapter(undefined);
    setError('');
    setMissingUser(undefined);
    const fail = (failure: unknown) => {
      if (current) setError(failure instanceof Error ? failure.message : 'The configured Chat service is unavailable.');
    };
    // A browser holding a person link opens only as that person's own user. When that
    // can't be honoured, nothing opens: never the owner's conversation in their place.
    if (readBrowserChatPerson() && !actingChatUser(selected)) return () => { current = false; };
    try {
      const host = browserHost(selected);
      const origin = window.location.origin;
      const open = () => {
        if (!current) return;
        const { transport, profile } = createPublic019Transport({
          baseUrl: `${origin}/__chat`,
          targetGateway: selected.gateway,
          restHumanSendEnabled: selected.restHumanSendEnabled,
          host,
        });
        setAdapter({ ...createTightbeamAdapter(transport, profile),
          activitySummaries: createActivitySummaryTransport(host.fetch, `${origin}/__chat`),
          // The service's credential for this belongs to the configured owner, so only the owner gets the choice.
          ...(selected.sessionModelChoiceEnabled === true && !actingChatUser(selected)
            ? { sessionModelChoice: createSessionModelChoiceTransport(host.fetch, `${origin}/__chat`) } : {}) });
      };
      // A person acts as their own Tightbeam user. Only an existing user can act;
      // otherwise the person is told, and the conversation never opens as its owner.
      const user = actingChatUser(selected);
      if (user) void chatUserExists(host, user).then(exists => {
        if (exists) open();
        else if (current) setMissingUser(user);
      }, fail);
      else open();
    } catch (failure) {
      fail(failure);
    }
    return () => { current = false; };
  }, [selected?.gateway, selected?.sessionKey, selected?.principalKey, selected?.deviceId,
    selected?.restHumanSendEnabled, selected?.workItemPillsEnabled, selected?.submitter?.identity, selected?.submitter?.displayName,
    selected?.sessionModelChoiceEnabled]);

  const listUsers = useMemo(() => selected && (async () =>
    (await listChatUsers(browserHost(selected))).filter(user => user !== selected.principalKey)),
  [selected?.gateway, selected?.principalKey, selected?.restHumanSendEnabled]);

  // For a person acting as their own user, the Gateway's "not found" may mean the
  // conversation isn't open to that user; say what Tightbeam answered, not that it is gone.
  const actingUser = selected ? actingChatUser(selected) : undefined;
  const personUnhonoured = Boolean(selected && person && !actingUser);

  if (selected && adapter) {
    const chat = <TightbeamChat sessionKey={selected.sessionKey} adapter={adapter}
      configuredConversationHref={configuredConversationHref}
      submitterAttributionEnabled={selected.restHumanSendEnabled === true}
      personLinkTarget={{ baseHref: `${window.location.origin}${window.location.pathname}`,
        gateway: selected.gateway, sessionKey: selected.sessionKey, listUsers }}
      {...(actingUser ? { sessionNotFoundText: `Tightbeam answered “not found” when the user “${actingUser}” opened this conversation, so it may not be open to that user. Ask the person who shared this link.` } : {})}
      scrollPinnedPrompts={selected.scrollPinnedPromptsEnabled === true}
      longPromptClamp={selected.longPromptClampEnabled === true} />;
    return chat;
  }
  if (resolution.kind === 'configuration-error') return <main className="chat-entry-state">
    <p className="tb-chat-empty">No conversation is available.</p>
    {configurationError && <details><summary>Details</summary><p>{configurationError}</p></details>}
  </main>;

  return <main className="chat-entry-state">
    {resolution.kind === 'invalid-selection' && <div role="alert">
      <p>{resolution.message}</p>
      {configurationError && <details><summary>Details</summary><p>{configurationError}</p></details>}
      {pinned ? <a href={window.location.pathname || '/'}>Open your conversation</a>
        : resolution.canRecoverToConfigured &&
        <a href={window.location.pathname || '/'}>Open the configured conversation</a>}
    </div>}
    {unavailable && <div role="alert">
      <p>{unavailable.message}</p>
      {configurationError && <details><summary>Details</summary><p>{configurationError}</p></details>}
      {!pinned && unavailable.canRecoverToConfigured &&
        <a href={window.location.pathname || '/'}>Open the configured conversation</a>}
    </div>}
    {personUnhonoured && person && <div role="alert" className="chat-person-unavailable">
      <p>This link opens the conversation as {person.displayName}'s own Tightbeam user, and this Chat can't do that yet, so it won't open the conversation.</p>
      <p>Ask the person who shared it.</p>
    </div>}
    {missingUser && <div role="alert" className="chat-person-missing-user">
      <p>{person?.displayName ?? missingUser} isn't a Tightbeam user yet, so this link can't open the conversation.</p>
      <p>Ask the person who shared it to add the user “{missingUser}” in Tightbeam, then reload this page.</p>
    </div>}
    {selected && !adapter && !error && !missingUser && !personUnhonoured && <p role="status">Connecting…</p>}
    {error && <div role="alert">
      <p>Couldn't open the conversation.</p>
      <details><summary>Details</summary><p>{error}</p></details>
      {configuredConversationHref &&
        <a href={configuredConversationHref}>Open the configured conversation</a>}
    </div>}
  </main>;
}
