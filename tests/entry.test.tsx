import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HostPage } from '../examples/HostPage';
import { RuntimeEntry } from '../examples/RuntimeEntry';
import { loadConfiguredChatTarget, resolveEntrySelection } from '../examples/entry';

const defaultTarget = {
  gateway: 'https://gateway.example:8443',
  sessionKey: 'agent:example/chat',
  principalKey: 'example-user',
  deviceId: 'chat_abc123',
};

beforeEach(() => window.history.replaceState({}, '', '/'));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

describe('direct browser entry', () => {
  it('passes only the advertised marker-route capability from server configuration', async () => {
    const fixtureTarget = { ...defaultTarget, principalKey: 'fixture-principal' };
    const load = async (readMarkerRoute: unknown) => loadConfiguredChatTarget(async () => new Response(
      JSON.stringify({ ...fixtureTarget, readMarkerRoute }), { status: 200 },
    ));

    expect((await load('gateway-configured-user')).readMarkerRoute).toBe('gateway-configured-user');
    expect((await load('gateway-user-device')).readMarkerRoute).toBe('gateway-user-device');
    expect((await load('unexpected-route')).readMarkerRoute).toBeUndefined();
    expect((await load(undefined)).readMarkerRoute).toBeUndefined();
  });

  it('enables REST human sending only when explicitly advertised by the server', async () => {
    const load = async (restHumanSendEnabled: unknown) => loadConfiguredChatTarget(async () => new Response(
      JSON.stringify({ ...defaultTarget, restHumanSendEnabled }), { status: 200 },
    ));

    expect((await load(true)).restHumanSendEnabled).toBe(true);
    expect((await load(false)).restHumanSendEnabled).toBeUndefined();
    expect((await load('1')).restHumanSendEnabled).toBeUndefined();
    for (const [value, expected] of [[true, true], ['1', undefined], [undefined, undefined]]) {
      const target = await loadConfiguredChatTarget(async () => new Response(
        JSON.stringify({ ...defaultTarget, workItemPillsEnabled: value }), { status: 200 }));
      expect(target.workItemPillsEnabled).toBe(expected);
    }
  });

  it('turns on the long-prompt view only when the server says so explicitly', async () => {
    for (const [value, expected] of [[true, true], ['1', undefined], [false, undefined], [undefined, undefined]]) {
      const target = await loadConfiguredChatTarget(async () => new Response(
        JSON.stringify({ ...defaultTarget, longPromptClampEnabled: value }), { status: 200 }));
      expect(target.longPromptClampEnabled).toBe(expected);
    }
  });

  it('turns on scroll-pinned prompts only when the server says so explicitly', async () => {
    for (const [value, expected] of [[true, true], ['1', undefined], [false, undefined], [undefined, undefined]]) {
      const target = await loadConfiguredChatTarget(async () => new Response(
        JSON.stringify({ ...defaultTarget, scrollPinnedPromptsEnabled: value }), { status: 200 }));
      expect(target.scrollPinnedPromptsEnabled).toBe(expected);
    }
  });

  it('accepts supplied submitter fields only with the enabled REST transport', async () => {
    const source = { ...defaultTarget, restHumanSendEnabled: true,
      submitter: { identity: 'person@example.test', displayName: '  Riley  ' } };
    const enabled = await loadConfiguredChatTarget(async () => new Response(JSON.stringify(source), { status: 200 }));
    expect(enabled.submitter).toEqual({ identity: 'person@example.test', displayName: 'Riley' });

    const disabled = await loadConfiguredChatTarget(async () => new Response(JSON.stringify({ ...source,
      restHumanSendEnabled: false }), { status: 200 }));
    expect(disabled.submitter).toBeUndefined();
  });

  it('keeps the REST flag, marker route and submitter when a link names the configured Gateway, and drops them for another', () => {
    const configured = { ...defaultTarget, readMarkerRoute: 'gateway-configured-user' as const, restHumanSendEnabled: true,
      submitter: { identity: 'person@example.test', displayName: 'Riley' } };
    const linkTo = (gateway: string) => resolveEntrySelection(
      new URLSearchParams({ gateway, session: 'agent:example/linked' }).toString(), configured);

    const same = linkTo(defaultTarget.gateway);
    expect(same).toMatchObject({ kind: 'selected', source: 'link' });
    expect(same.kind === 'selected' && same.target).toMatchObject({
      gateway: defaultTarget.gateway, sessionKey: 'agent:example/linked', principalKey: 'example-user',
      deviceId: 'chat_abc123', readMarkerRoute: 'gateway-configured-user', restHumanSendEnabled: true,
      submitter: { identity: 'person@example.test', displayName: 'Riley' },
    });

    const other = linkTo('https://other.example');
    expect(other.kind === 'selected' && other.target).toMatchObject({ gateway: 'https://other.example' });
    const otherTarget = other.kind === 'selected' ? other.target : {};
    expect(otherTarget).not.toHaveProperty('restHumanSendEnabled');
    expect(otherTarget).not.toHaveProperty('readMarkerRoute');
    expect(otherTarget).not.toHaveProperty('submitter');
  });

  it('keeps Chat and sending available when conversation endpoints are unavailable', async () => {
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      error: { code: 'chat_gateway_unavailable' },
    }), { status: 503, headers: { 'content-type': 'application/json' } }));
    class IdleWebSocket {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;
      constructor(readonly url: string) {}
      close() {}
      send(_data: string) {}
    }
    const socketSpy = vi.fn(function (url: string) { return new IdleWebSocket(url); });
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('WebSocket', socketSpy);

    render(<HostPage defaultTarget={defaultTarget} />);

    expect(await screen.findByRole('textbox', { name: /message to/i })).toBeTruthy();
    expect(screen.getByText('Reconnecting…')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Details', { selector: 'summary' }).closest('details')?.open).toBe(false);
    expect(screen.queryByText(defaultTarget.gateway)).toBeNull();
    expect(screen.queryByText(defaultTarget.sessionKey)).toBeNull();
    expect(screen.queryByLabelText(/device id|device token/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /sign in|pair/i })).toBeNull();
    await waitFor(() => expect(fetchSpy.mock.calls.some(([input]) =>
      new URL(String(input)).pathname.endsWith('/messages'))).toBe(true));
    const request = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(request.pathname).toBe(`/__chat/api/sessions/${encodeURIComponent(defaultTarget.sessionKey)}`);
    expect(request.searchParams.get('gateway')).toBe(defaultTarget.gateway);
    const paths = fetchSpy.mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(paths).toContain(`/__chat/api/sessions/${encodeURIComponent(defaultTarget.sessionKey)}/messages`);
    expect(paths).not.toContain(`/__chat/api/sessions/${encodeURIComponent(defaultTarget.sessionKey)}/turns`);
    expect(new URL(socketSpy.mock.calls[0][0]).pathname).toBe('/__chat/ws/changes');
  });

  it('opens Chat without querying Gateway release metadata', async () => {
    const sockets: { url: string; close: () => void; send: (data: string) => void }[] = [];
    class WebSocketStub {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;
      constructor(readonly url: string) {
        sockets.push(this);
        queueMicrotask(() => {
          this.onopen?.(new Event('open'));
          this.onmessage?.({ data: JSON.stringify({ type: 'auth_result', success: true,
            userId: defaultTarget.principalKey, sessionKey: defaultTarget.sessionKey }) } as MessageEvent);
        });
      }
      close() {}
      send(data: string) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe') {
          this.onmessage?.({ data: JSON.stringify({ type: 'subscription_ready',
            subscriptionId: frame.subscriptionId }) } as MessageEvent);
        }
      }
    }
    const fetchSpy = vi.fn<typeof fetch>(async (input) => {
      const path = new URL(String(input)).pathname;
      const body = path.includes('/tool-calls')
        ? { schemaVersion: 1, resource: 'tool calls', items: [], page: { hasMoreBefore: false } }
        : path.endsWith('/record-events')
        ? { schemaVersion: 1, resource: 'record events', items: [], page: { hasMoreBefore: false } }
        : path.endsWith('/turn-events')
        ? { schemaVersion: 1, resource: 'turn events', items: [], page: { hasMoreBefore: false } }
        : path.endsWith('/turns')
        ? { schemaVersion: 1, resource: 'turns', items: [], page: { hasMoreBefore: false } }
        : path.endsWith('/messages')
        ? { schemaVersion: 1, resource: 'transcript messages', items: [],
          page: { oldestCursor: null, newestCursor: null, hasMoreBefore: false, hasMoreAfter: false } }
        : { schemaVersion: 1, resource: 'sessions', item: {
          sessionKey: defaultTarget.sessionKey, rowVersion: 1, displayName: 'Example agent',
        } };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('WebSocket', WebSocketStub);

    render(<HostPage defaultTarget={defaultTarget} />);

    await waitFor(() => expect(sockets).toHaveLength(1));
    const socketUrl = new URL(sockets[0].url);
    expect(socketUrl.pathname).toBe('/__chat/ws/changes');
    expect(socketUrl.searchParams.get('protocolVersion')).toBe('2');
    await waitFor(() => {
      const paths = fetchSpy.mock.calls.map(([input]) => new URL(String(input)).pathname);
      expect(paths).toContain(`/__chat/api/sessions/${encodeURIComponent(defaultTarget.sessionKey)}/messages`);
      expect(paths.some(path => path.endsWith('/tool-calls'))).toBe(true);
    });
    const paths = fetchSpy.mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(paths).toContain(`/__chat/api/sessions/${encodeURIComponent(defaultTarget.sessionKey)}`);
    expect(paths).toContain(`/__chat/api/sessions/${encodeURIComponent(defaultTarget.sessionKey)}/messages`);
    expect(paths.some(path => path.endsWith('/turns'))).toBe(false);
    expect(paths.some(path => path.endsWith('/version'))).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('renders configured-root history when an empty forward catch-up page has no older cursor', async () => {
    let releaseSubscription: (() => void) | undefined;
    const message = {
      id: 'm_root_1', seq: 1, sessionKey: defaultTarget.sessionKey, role: 'user',
      sender: `user:${defaultTarget.principalKey}`, deviceId: defaultTarget.deviceId,
      clientMessageId: 'c_root_1', content: 'Configured root history',
      at: Date.parse('2026-10-29T00:00:00.000Z'), rowVersion: 1, attachments: [],
    };
    class ReadyWebSocket {
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;
      constructor(readonly url: string) {
        queueMicrotask(() => {
          this.onopen?.(new Event('open'));
          this.onmessage?.({ data: JSON.stringify({ type: 'auth_result', success: true,
            userId: defaultTarget.principalKey, sessionKey: defaultTarget.sessionKey }) } as MessageEvent);
        });
      }
      close() {}
      send(data: string) {
        const frame = JSON.parse(data);
        if (frame.type === 'subscribe' && frame.subscriptionId.startsWith('chat:')) {
          releaseSubscription = () => this.onmessage?.({ data: JSON.stringify({ type: 'subscription_ready',
            subscriptionId: frame.subscriptionId }) } as MessageEvent);
        }
      }
    }
    const fetchSpy = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input), window.location.origin);
      const path = url.pathname;
      const body = path === '/chat-config.json'
        ? defaultTarget
        : path.endsWith('/tool-calls')
        ? { schemaVersion: 1, resource: 'tool calls', items: [], page: { hasMoreBefore: false } }
        : path.endsWith('/record-events')
        ? { schemaVersion: 1, resource: 'record events', items: [], page: { hasMoreBefore: false } }
        : path.endsWith('/turn-events')
        ? { schemaVersion: 1, resource: 'turn events', items: [], page: { hasMoreBefore: false } }
        : path.endsWith('/turns')
        ? { schemaVersion: 1, resource: 'turns', items: [], page: { hasMoreBefore: false } }
        : path.endsWith('/messages') && url.searchParams.has('after')
        ? { schemaVersion: 1, resource: 'transcript messages', items: [],
          page: { oldestCursor: null, newestCursor: null, hasMoreBefore: true, hasMoreAfter: false } }
        : path.endsWith('/messages')
        ? { schemaVersion: 1, resource: 'transcript messages', items: [message],
          page: { oldestCursor: null, newestCursor: 'root-newest-cursor',
            hasMoreBefore: false, hasMoreAfter: false } }
        : { schemaVersion: 1, resource: 'sessions', item: {
          sessionKey: defaultTarget.sessionKey, rowVersion: 1, displayName: 'Example agent',
        } };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('WebSocket', ReadyWebSocket);

    render(<RuntimeEntry />);

    const log = await screen.findByRole('log');
    expect(await within(log).findByText('Configured root history')).toBeTruthy();
    expect(fetchSpy.mock.calls[0][0]).toBe('/chat-config.json');
    const historyRequest = fetchSpy.mock.calls
      .map(([input]) => new URL(String(input), window.location.origin))
      .find((url) => url.pathname.endsWith('/messages'));
    expect(historyRequest?.pathname).toBe(`/__chat/api/sessions/${encodeURIComponent(defaultTarget.sessionKey)}/messages`);
    expect(historyRequest?.searchParams.get('tail')).toBe('true');
    await waitFor(() => expect(releaseSubscription).toBeTypeOf('function'));
    releaseSubscription?.();
    await waitFor(() => expect(fetchSpy.mock.calls.some(([input]) =>
      new URL(String(input), window.location.origin).searchParams.has('after'))).toBe(true));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps a linked target selected and reports its local history failure', async () => {
    const linkedSession = 'agent:example/linked-chat';
    const search = new URLSearchParams({ gateway: defaultTarget.gateway, session: linkedSession }).toString();
    window.history.replaceState({}, '', `/?${search}`);
    const fetchSpy = vi.fn<typeof fetch>().mockRejectedValue(new Error('fixture'));
    vi.stubGlobal('fetch', fetchSpy);

    render(<HostPage defaultTarget={defaultTarget} />);

    expect(await screen.findByRole('textbox', { name: /message to/i })).toBeTruthy();
    expect(await screen.findByText("Some history couldn't load")).toBeTruthy();
    expect(screen.queryByText(linkedSession)).toBeNull();
    expect(screen.queryByText(defaultTarget.sessionKey)).toBeNull();
    const request = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(request.searchParams.get('gateway')).toBe(defaultTarget.gateway);
  });

  it('keeps a different-Gateway link selected and reports unavailable mapping without default substitution', async () => {
    window.history.replaceState({}, '', '/?gateway=https%3A%2F%2Fother.example&session=agent%3Aother%2Fchat');
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: { code: 'chat_gateway_unavailable' } }),
    } as Response);
    vi.stubGlobal('fetch', fetchSpy);

    render(<HostPage defaultTarget={defaultTarget} />);

    expect(await screen.findByRole('textbox', { name: /message to/i })).toBeTruthy();
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(await screen.findByText("Some history couldn't load")).toBeTruthy();
    fireEvent.click(screen.getByText('Details', { exact: true }));
    expect((await screen.findByRole('link', { name: 'Open the configured conversation' })).getAttribute('href')).toBe('/');
    expect(screen.getByRole('button', { name: /^Retry$/ })).toBeTruthy();
    expect(screen.queryByText('https://other.example')).toBeNull();
    expect(screen.queryByText('agent:other/chat')).toBeNull();
    const request = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(request.searchParams.get('gateway')).toBe('https://other.example');
    expect(screen.queryByText(defaultTarget.sessionKey)).toBeNull();
  });

  it('shows a plain empty state when no configured conversation is available', () => {
    render(<HostPage defaultTarget={{}} />);
    expect(screen.getByText('No conversation is available.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/SESSION_KEY|gateway\.example/)).toBeNull();
    expect(screen.queryByRole('button', { name: /sign in|pair/i })).toBeNull();
  });
});
