import { AuthorizationError, type HostIdentity } from '../src/types';
import type { Public019Channel, Public019Host } from '../src/public019';
import { normalizeSubmitterAttribution, readBrowserRememberedSubmitterDisplayName } from '../src/submitterAttribution';
import { personSubmitter, readBrowserChatPerson } from '../src/personLink';
import type { ChatTarget } from './entry';

function isAuthorizationFailureCode(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return ['unauthorized', 'forbidden', 'not_authorized', 'not_authenticated',
    'authentication_failed', 'auth_failed'].includes(value.toLowerCase());
}

type SocketPath = '/ws' | '/ws/changes' | '/ws/work-changes';

/** Header and WebSocket parameter naming the Tightbeam user this browser acts as (see the Chat server). */
export const CHAT_USER_HEADER = 'x-tightbeam-chat-user';
const CHAT_USER_PARAMETER = 'user';

/**
 * The Tightbeam user a person from a per-person link acts as. Only REST human
 * send carries another user's posts, so without it the person acts as before.
 */
export function actingChatUser(target: ChatTarget): string | undefined {
  return target.restHumanSendEnabled === true ? readBrowserChatPerson()?.id : undefined;
}

function chatSocketUrl(path: SocketPath, target: ChatTarget, user?: string): URL {
  const url = new URL(`/__chat${path}`, window.location.origin);
  if (user) url.searchParams.set(CHAT_USER_PARAMETER, user);
  if (path !== '/ws') url.searchParams.set('protocolVersion', '2');
  url.searchParams.set('gateway', target.gateway);
  if (path !== '/ws/work-changes') url.searchParams.set('sessionKey', target.sessionKey);
  url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return url;
}

/** The Chat service owns its provisioned Gateway credential and auth frames. */
export function browserHost(target: ChatTarget): Public019Host {
  const user = actingChatUser(target);
  const identity: HostIdentity = { principalKey: user ?? target.principalKey, deviceId: target.deviceId };
  const currentIdentity = (): HostIdentity => {
    if (target.restHumanSendEnabled !== true) return identity;
    // A person opened from a per-person link posts as that person, ahead of tailnet attribution.
    const person = readBrowserChatPerson();
    const submitter = person ? personSubmitter(person, readBrowserRememberedSubmitterDisplayName())
      : normalizeSubmitterAttribution(target.submitter, readBrowserRememberedSubmitterDisplayName());
    return submitter ? Object.freeze({ ...identity, submitter }) : identity;
  };

  function open(path: SocketPath, signal: AbortSignal): Promise<Public019Channel> {
    const human = path === '/ws';
    const socket = new WebSocket(chatSocketUrl(path, target, user));
    return new Promise((resolve, reject) => {
      let ready = false;
      let authenticated = false;
      let frameListener: ((frame: unknown) => void) | undefined;
      let closeListener: ((event?: { code?: number }) => void) | undefined;
      let connectionTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(
        () => fail(new Error('Chat connection timed out.')), 15000);
      const clearConnectionTimer = () => {
        if (connectionTimer !== undefined) clearTimeout(connectionTimer);
        connectionTimer = undefined;
      };
      const cleanup = () => { clearConnectionTimer(); signal.removeEventListener('abort', abort); };
      const fail = (error: Error) => { cleanup(); socket.close(); reject(error); };
      const abort = () => { cleanup(); socket.close(); if (!ready) reject(new Error('Connection aborted.')); };
      const complete = () => {
        ready = true;
        clearConnectionTimer();
        resolve({
          send: (frame) => socket.send(JSON.stringify(frame)),
          listen: (onFrame, onClose) => {
            frameListener = onFrame;
            closeListener = onClose;
            return () => { frameListener = undefined; closeListener = undefined; };
          },
          close: () => { cleanup(); socket.close(); },
        });
      };
      signal.addEventListener('abort', abort, { once: true });
      socket.onopen = () => {
        // Human sends wait for authentication and sync; time only the socket open.
        if (human) clearConnectionTimer();
      };
      socket.onmessage = (event) => {
        try {
          const frame = JSON.parse(String(event.data));
          if (ready) { frameListener?.(frame); return; }
          if (frame.type === 'auth_result') {
            if (!frame.success || frame.userId !== identity.principalKey) {
              fail(new AuthorizationError('The configured Chat identity was refused.'));
              return;
            }
            if (human) {
              const sessionKeys = Array.isArray(frame.sessionKeys) ? frame.sessionKeys : [];
              if (frame.sessionId !== `conn_${identity.deviceId}` || !sessionKeys.includes(target.sessionKey)) {
                fail(new AuthorizationError('The configured Chat conversation was refused.'));
                return;
              }
              authenticated = true;
            } else {
              if (path === '/ws/changes' && frame.sessionKey !== target.sessionKey) {
                fail(new AuthorizationError('The configured Chat conversation was refused.'));
                return;
              }
              complete();
            }
          } else if (human && frame.type === 'sync_complete' && authenticated) {
            complete();
          } else if (frame.type === 'error') {
            fail(isAuthorizationFailureCode(frame.code)
              ? new AuthorizationError('The configured Chat connection was refused.')
              : new Error('The Chat connection could not be established.'));
          }
        } catch {
          if (!ready) fail(new Error('Invalid Chat connection response.'));
          else socket.close();
        }
      };
      socket.onerror = () => { if (!ready) fail(new Error('Could not connect to the Chat service.')); };
      socket.onclose = (event) => {
        cleanup();
        if (ready) closeListener?.({ code: event.code });
        else reject(new Error('Chat service closed before connection readiness.'));
      };
      if (signal.aborted) abort();
    });
  }

  // A person acting as their own user keeps their own read marker. A person who
  // cannot (REST human send off) would share the owner's, so they keep none.
  const ownsReadMarker = Boolean(user) || !readBrowserChatPerson();
  return {
    currentIdentity,
    ...(target.readMarkerRoute && ownsReadMarker ? {
      readMarkerRoute: target.readMarkerRoute,
      readMarkerOperatorPrincipalKey: identity.principalKey,
    } : {}),
    fetch: (input, init) => {
      let url: URL;
      try { url = new URL(input, window.location.origin); }
      catch { return Promise.reject(new Error('Invalid Chat service request.')); }
      if (url.origin !== window.location.origin || !url.pathname.startsWith('/__chat/')) {
        return Promise.reject(new Error('Chat requests must remain on the configured service origin.'));
      }
      const gateways = url.searchParams.getAll('gateway');
      if (gateways.length > 1 || (gateways.length === 1 && gateways[0] !== target.gateway)) {
        return Promise.reject(new Error('Chat requests must use the selected Gateway.'));
      }
      url.searchParams.set('gateway', target.gateway);
      const headers = new Headers(init?.headers);
      headers.delete('authorization');
      if (user) headers.set(CHAT_USER_HEADER, encodeURIComponent(user));
      return fetch(url, {
        ...init,
        headers,
        credentials: 'same-origin',
        redirect: 'error',
      });
    },
    openAuthenticatedChanges: (signal) => open('/ws/changes', signal),
    openAuthenticatedHuman: (signal) => open('/ws', signal),
    ...(target.workItemPillsEnabled === true
      ? { openAuthenticatedWorkChanges: (signal: AbortSignal) => open('/ws/work-changes', signal) } : {}),
  };
}

/** The existing Tightbeam users, as the Gateway lists them. Chat never makes users. */
export async function listChatUsers(host: Pick<Public019Host, 'fetch'>): Promise<string[]> {
  const response = await host.fetch('/__chat/api/users', { cache: 'no-store' });
  if (!response.ok) throw new Error(`Couldn't load Tightbeam users (HTTP ${response.status}).`);
  const body: unknown = await response.json().catch(() => undefined);
  const items = body && typeof body === 'object' ? (body as { items?: unknown }).items : undefined;
  if (!Array.isArray(items)) throw new Error("Couldn't load Tightbeam users (unreadable reply).");
  return items.flatMap(item => item && typeof item === 'object' && typeof (item as { userId?: unknown }).userId === 'string'
    ? [(item as { userId: string }).userId] : []);
}

/** Whether a Tightbeam user exists; a failure other than "not found" is thrown. */
export async function chatUserExists(host: Pick<Public019Host, 'fetch'>, userId: string): Promise<boolean> {
  const response = await host.fetch(`/__chat/api/users/${encodeURIComponent(userId)}`, { cache: 'no-store' });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`Couldn't check this person's Tightbeam user (HTTP ${response.status}).`);
  return true;
}

/** What recording a conversation share in Tightbeam came to. */
export type ChatShareOutcome = 'shared' | 'unsupported';

/** The Gateway feature that says it can record conversation shares. */
export const SESSION_SHARES_FEATURE = 'session-shares-v1';

function gatewayError(body: unknown): { code?: string; message?: string } {
  const error = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  if (!error || typeof error !== 'object') return {};
  const { code, message } = error as { code?: unknown; message?: unknown };
  return { ...(typeof code === 'string' ? { code } : {}), ...(typeof message === 'string' ? { message } : {}) };
}

/**
 * Records in Tightbeam that a conversation is shared with an existing user, so they can
 * read and post in it as themselves. Tightbeam decides who may share. A Gateway whose
 * version doesn't list the sharing feature is reported as unsupported, without asking it.
 */
export async function shareChatSession(host: Pick<Public019Host, 'fetch'>, sessionKey: string, userId: string): Promise<ChatShareOutcome> {
  const version = await host.fetch('/__chat/gateway/version', { cache: 'no-store' });
  if (!version.ok) throw new Error(`Couldn't check whether this Tightbeam can share conversations (HTTP ${version.status}).`);
  const features: unknown = ((await version.json().catch(() => undefined)) as { features?: unknown } | undefined)?.features;
  if (!Array.isArray(features) || !features.includes(SESSION_SHARES_FEATURE)) return 'unsupported';
  const response = await host.fetch(`/__chat/api/sessions/${encodeURIComponent(sessionKey)}/shares`, { method: 'POST',
    cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId }) });
  if (response.ok) return 'shared';
  const { code, message } = gatewayError(await response.json().catch(() => undefined));
  throw new Error(`Tightbeam didn't share this conversation with “${userId}” (${code ?? `HTTP ${response.status}`}${message ? `: ${message}` : ''}).`);
}
