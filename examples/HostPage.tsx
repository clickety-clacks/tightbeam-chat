import { useEffect, useState } from 'react';
import { TightbeamChat, createPublic019Transport, createTightbeamAdapter, type TightbeamAdapter } from '../src';
import { createActivitySummaryTransport } from '../src/activitySummaries';
import { actingChatUser, browserHost, ensureChatUser } from './browserHost';
import { resolveEntrySelection, type ConfiguredChatTarget } from './entry';
import { pinnedSearch, readBrowserChatPerson, readPersonLink } from '../src/personLink';

export function HostPage({ defaultTarget, configurationError }: {
  readonly defaultTarget: ConfiguredChatTarget;
  readonly configurationError?: string;
}) {
  const [adapter, setAdapter] = useState<TightbeamAdapter>();
  const [error, setError] = useState('');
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
    const fail = (failure: unknown) => {
      if (current) setError(failure instanceof Error ? failure.message : 'The configured Chat service is unavailable.');
    };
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
          activitySummaries: createActivitySummaryTransport(host.fetch, `${origin}/__chat`) });
      };
      // A person acts as their own Tightbeam user, so it must exist first. This also
      // brings links made before users existed onto their user.
      const user = actingChatUser(selected);
      if (user) void ensureChatUser(host, user).then(open, fail);
      else open();
    } catch (failure) {
      fail(failure);
    }
    return () => { current = false; };
  }, [selected?.gateway, selected?.sessionKey, selected?.principalKey, selected?.deviceId,
    selected?.restHumanSendEnabled, selected?.workItemPillsEnabled, selected?.submitter?.identity, selected?.submitter?.displayName]);

  if (selected && adapter) {
    const chat = <TightbeamChat sessionKey={selected.sessionKey} adapter={adapter}
      configuredConversationHref={configuredConversationHref}
      submitterAttributionEnabled={selected.restHumanSendEnabled === true}
      personLinkTarget={{ baseHref: `${window.location.origin}${window.location.pathname}`,
        gateway: selected.gateway, sessionKey: selected.sessionKey,
        createUser: userId => ensureChatUser(browserHost(selected), userId) }}
      scrollPinnedPrompts={selected.scrollPinnedPromptsEnabled === true}
      longPromptClamp={selected.longPromptClampEnabled === true} />;
    // Names travel only with REST sends; say so rather than post under the owner silently.
    if (!person || selected.restHumanSendEnabled === true) return chat;
    return <div className="chat-person-frame">
      <p className="chat-person-note" role="note">
        This Chat can't attach your name yet, so what you send, {person.displayName}, is shown as sent by the conversation's owner.
      </p>
      <div className="chat-person-chat">{chat}</div>
    </div>;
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
    {selected && !adapter && !error && <p role="status">Connecting…</p>}
    {error && <div role="alert">
      <p>Couldn't open the conversation.</p>
      <details><summary>Details</summary><p>{error}</p></details>
      {configuredConversationHref &&
        <a href={configuredConversationHref}>Open the configured conversation</a>}
    </div>}
  </main>;
}
