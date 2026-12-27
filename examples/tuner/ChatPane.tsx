import { useEffect, useMemo, useRef } from 'react';
import { TightbeamChat, createPublic019Transport, createSessionModelChoiceTransport, createTightbeamAdapter,
  type ChatRuntime, type ConnectionDetailRow, type TightbeamAdapter } from '../../src';
import { createActivitySummaryTransport } from '../../src/activitySummaries';
import { browserHost } from '../browserHost';
import type { ChatTarget } from '../entry';

/** What Tuner learns from the open conversation: this browser's sends. */
export interface ChatObserver {
  readonly onSendStarted: (sessionKey: string, clientMessageId: string) => void;
  readonly onSendAccepted: (sessionKey: string, clientMessageId: string) => void;
  readonly onSendFailed: (sessionKey: string, clientMessageId: string) => void;
}

/** The same adapter the root page builds, watching sends so Replies can show waiting. */
function tunerAdapter(target: ChatTarget, observer: { current: ChatObserver }): TightbeamAdapter {
  const host = browserHost(target);
  const origin = window.location.origin;
  const { transport, profile } = createPublic019Transport({
    baseUrl: `${origin}/__chat`, targetGateway: target.gateway, host,
  });
  const base = createTightbeamAdapter(transport, profile);
  return {
    decisionRequests: base.decisionRequests,
    activitySummaries: createActivitySummaryTransport(host.fetch, `${origin}/__chat`),
    sessionModelChoice: createSessionModelChoiceTransport(host.fetch, `${origin}/__chat`),
    open(sessionKey: string): ChatRuntime {
      const runtime = base.open(sessionKey);
      const reported = new Map<string, string>();
      runtime.subscribe(() => {
        for (const send of runtime.getSnapshot().sends) {
          if (reported.get(send.clientMessageId) === send.status) continue;
          reported.set(send.clientMessageId, send.status);
          if (send.status === 'pending') observer.current.onSendStarted(send.sessionKey, send.clientMessageId);
          else if (send.status === 'accepted') observer.current.onSendAccepted(send.sessionKey, send.clientMessageId);
          else if (send.status === 'failed') observer.current.onSendFailed(send.sessionKey, send.clientMessageId);
        }
      });
      return runtime;
    },
  };
}

export function ChatPane({ target, observer, connectionDetails, onWebLinkClick }: {
  readonly target: ChatTarget;
  readonly observer: ChatObserver;
  readonly connectionDetails?: readonly ConnectionDetailRow[];
  readonly onWebLinkClick?: (url: URL) => boolean;
}) {
  const observerRef = useRef(observer);
  useEffect(() => { observerRef.current = observer; }, [observer]);
  const adapter = useMemo(() => tunerAdapter(target, observerRef),
    // A new conversation gets its own connection, as on the root page.
    [target.gateway, target.sessionKey, target.principalKey, target.deviceId]);
  return <TightbeamChat key={target.sessionKey} sessionKey={target.sessionKey} adapter={adapter}
    submitterAttributionEnabled
    scrollPinnedPrompts={target.scrollPinnedPromptsEnabled === true}
    longPromptClamp={target.longPromptClampEnabled === true}
    connectionDetails={connectionDetails} releaseNotesPlatform="tuner-web" onWebLinkClick={onWebLinkClick} />;
}
