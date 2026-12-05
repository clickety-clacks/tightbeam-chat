import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RuntimeEntry } from '../examples/RuntimeEntry';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

function jsonResponse(value: unknown, ok = true, status = ok ? 200 : 500): Response {
  return { ok, status, json: async () => value } as Response;
}

const target = {
  gateway: 'https://gateway.example:8443',
  sessionKey: 'agent:example/chat?tab=1',
  principalKey: 'example-user',
  deviceId: 'chat_abc123',
};

function unavailableGatewayFetch(configuration: typeof target, status = 500, users = ['alice-7f3c01']) {
  return vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input), window.location.href);
    if (url.pathname === '/chat-config.json') return jsonResponse(configuration);
    const user = /^\/__chat\/api\/users\/([^/]+)$/.exec(url.pathname);
    if (user) {
      const userId = decodeURIComponent(user[1]);
      return users.includes(userId) ? jsonResponse({ item: { userId, isAdmin: true } })
        : jsonResponse({ error: { code: 'not_found' } }, false, 404);
    }
    const body = status === 503 ? { error: { code: 'chat_gateway_unavailable' } } : {};
    return jsonResponse(body, false, status);
  });
}

class InertWebSocket {
  close = vi.fn();
  send = vi.fn();
}

describe('runtime-configured browser entry', () => {
  it('keeps the conversation and composer available when history endpoints fail', async () => {
    const fetchMock = unavailableGatewayFetch(target);
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', InertWebSocket);

    render(<RuntimeEntry />);

    expect(await screen.findByRole('textbox', { name: /message to/i })).toBeTruthy();
    expect(await screen.findByText('Reconnecting…')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('log')).toBeTruthy();
    expect(screen.queryByText(target.gateway)).toBeNull();
    expect(screen.queryByText(target.sessionKey)).toBeNull();
    expect((screen.getByRole('textbox', { name: /message to/i }) as HTMLTextAreaElement).disabled).toBe(false);
    expect(screen.queryByText('Activity status could not be loaded.')).toBeNull();
    expect(fetchMock.mock.calls[0][0]).toBe('/chat-config.json');
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) =>
      new URL(String(input), window.location.href).pathname.endsWith('/messages'))).toBe(true));
    const request = new URL(String(fetchMock.mock.calls[1][0]), window.location.href);
    expect(request.pathname).toBe(`/__chat/api/sessions/${encodeURIComponent(target.sessionKey)}`);
    expect(request.searchParams.get('gateway')).toBe(target.gateway);
    expect(fetchMock.mock.calls.some(([input]) =>
      new URL(String(input), window.location.href).pathname.endsWith('/turns'))).toBe(false);
  });

  it('never opens a link person as the owner when this Chat cannot act as their user', async () => {
    window.localStorage.setItem('tightbeam-chat.person', JSON.stringify({ id: 'alice-7f3c01', displayName: 'Alice',
      gateway: target.gateway, sessionKey: target.sessionKey }));
    const ownerRequests = (fetchMock: ReturnType<typeof unavailableGatewayFetch>) =>
      fetchMock.mock.calls.filter(([input]) => String(input).includes('/__chat/'));
    try {
      const sockets: string[] = [];
      vi.stubGlobal('WebSocket', class extends InertWebSocket { constructor(url: string) { super(); sockets.push(String(url)); } });
      // REST human send off, whether unset or explicitly false for the pinned Gateway.
      for (const configuration of [target, { ...target, restHumanSendEnabled: false }]) {
        const fetchMock = unavailableGatewayFetch(configuration as typeof target);
        vi.stubGlobal('fetch', fetchMock);
        const view = render(<RuntimeEntry />);
        const alert = await screen.findByRole('alert');
        expect(alert.textContent).toContain("as Alice's own Tightbeam user, and this Chat can't do that yet");
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(screen.queryByRole('textbox', { name: /message to/i })).toBeNull();
        expect(screen.queryByRole('status')).toBeNull();
        // No adapter: no Chat-service request and no socket was made as the owner.
        expect(ownerRequests(fetchMock)).toEqual([]);
        expect(sockets).toEqual([]);
        view.unmount();
      }

      // With REST human send on, the same person opens as their own user.
      vi.stubGlobal('fetch', unavailableGatewayFetch({ ...target, restHumanSendEnabled: true } as typeof target));
      render(<RuntimeEntry />);
      expect(await screen.findByRole('textbox', { name: /message to/i })).toBeTruthy();
      expect(screen.queryByText(/can't do that yet/)).toBeNull();
    } finally {
      window.localStorage.clear();
    }
  });

  it('opens the owner normally when no person link is held, with REST human send off', async () => {
    vi.stubGlobal('WebSocket', InertWebSocket);
    vi.stubGlobal('fetch', unavailableGatewayFetch(target));
    render(<RuntimeEntry />);
    expect(await screen.findByRole('textbox', { name: /message to/i })).toBeTruthy();
    expect(screen.queryByText(/can't do that yet/)).toBeNull();
  });

  it('keeps a person from a link on the conversation the link was made for', async () => {
    window.localStorage.setItem('tightbeam-chat.person', JSON.stringify({ id: 'alice-7f3c01', displayName: 'Alice',
      gateway: target.gateway, sessionKey: target.sessionKey }));
    window.history.replaceState({}, '', `/?${new URLSearchParams([['gateway', target.gateway], ['session', 'agent:another']])}`);
    try {
      const fetchMock = unavailableGatewayFetch({ ...target, restHumanSendEnabled: true } as typeof target);
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal('WebSocket', InertWebSocket);
      render(<RuntimeEntry />);
      expect(await screen.findByRole('textbox', { name: /message to/i })).toBeTruthy();
      await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => new URL(String(input), window.location.href).pathname ===
        `/__chat/api/sessions/${encodeURIComponent(target.sessionKey)}`)).toBe(true));
      expect(fetchMock.mock.calls.some(([input]) => String(input).includes(encodeURIComponent('agent:another')))).toBe(false);
      expect(screen.queryByRole('link', { name: 'Open the configured conversation' })).toBeNull();
    } finally {
      window.localStorage.clear();
    }
  });

  it('rejects an incomplete or invalid person link visibly, keeps the saved pin and opens no conversation', async () => {
    const { adoptBrowserPersonLink } = await import('../examples/browserPerson');
    const stored = { id: 'alice-7f3c01', displayName: 'Alice', gateway: target.gateway, sessionKey: target.sessionKey };
    const incomplete = [
      [['person', 'mallory-000001'], ['name', 'Mallory']],
      [['gateway', target.gateway], ['person', 'mallory-000001'], ['name', 'Mallory']],
      [['session', 'agent:another'], ['person', 'mallory-000001'], ['name', 'Mallory']],
      [['gateway', target.gateway], ['session', 'agent:another'], ['session', 'agent:third'], ['person', 'mallory-000001']],
      [['gateway', target.gateway], ['gateway', 'https://other.example'], ['session', 'agent:another'], ['person', 'mallory-000001']],
      // Complete-looking links whose gateway is not a bare HTTP(S) origin, or whose session is blank.
      ...['https://gateway.example:8443/path', 'ftp://gateway.example', 'https://user:secret@gateway.example',
        'https://gateway.example/?x=1', 'not a url'].map(gateway =>
        [['gateway', gateway], ['session', target.sessionKey], ['person', 'mallory-000001'], ['name', 'Mallory']]),
      [['gateway', target.gateway], ['session', '   '], ['person', 'mallory-000001'], ['name', 'Mallory']],
    ];
    for (const params of incomplete) {
      window.localStorage.setItem('tightbeam-chat.person', JSON.stringify(stored));
      const search = `?${new URLSearchParams(params)}`;
      window.history.replaceState({}, '', `/${search}`);
      const fetchMock = unavailableGatewayFetch(target);
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal('WebSocket', InertWebSocket);
      try {
        adoptBrowserPersonLink();
        expect(window.location.search).toBe(search);
        expect(JSON.parse(window.localStorage.getItem('tightbeam-chat.person')!)).toEqual(stored);
        const view = render(<RuntimeEntry />);
        expect(await screen.findByText('This Chat link is invalid. Its requested target was not selected.')).toBeTruthy();
        expect(screen.getByRole('link', { name: 'Open your conversation' }).getAttribute('href')).toBe('/');
        expect(screen.queryByRole('textbox', { name: /message to/i })).toBeNull();
        expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/__chat/api/sessions/'))).toBe(false);
        expect(JSON.parse(window.localStorage.getItem('tightbeam-chat.person')!)).toEqual(stored);
        view.unmount();
      } finally {
        window.localStorage.clear();
      }
    }
  });

  it('keeps a person whose link could not be saved on the linked conversation, as that person', async () => {
    const { holdTabChatPerson, readPersonLink } = await import('../src/personLink');
    const search = `?${new URLSearchParams([['gateway', target.gateway], ['session', target.sessionKey],
      ['person', 'alice-7f3c01'], ['name', 'Alice']])}`;
    window.history.replaceState({}, '', `/${search}`);
    holdTabChatPerson(readPersonLink(search).person);
    try {
      const fetchMock = unavailableGatewayFetch({ ...target, restHumanSendEnabled: true, readMarkerRoute: 'gateway-configured-user' } as typeof target);
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal('WebSocket', InertWebSocket);
      render(<RuntimeEntry />);
      expect(await screen.findByRole('textbox', { name: /message to/i })).toBeTruthy();
      expect(screen.queryByText(/This Chat link is invalid/)).toBeNull();
      await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => new URL(String(input), window.location.href).pathname ===
        `/__chat/api/sessions/${encodeURIComponent(target.sessionKey)}`)).toBe(true));
      // Every Chat request names the person's own Tightbeam user.
      const chatCalls = fetchMock.mock.calls.filter(([input]) => String(input).includes('/__chat/'));
      expect(chatCalls.length).toBeGreaterThan(0);
      for (const [, init] of chatCalls) expect(new Headers(init?.headers).get('x-tightbeam-chat-user')).toBe('alice-7f3c01');
    } finally {
      holdTabChatPerson(undefined);
    }
  });

  it('tells a person the Gateway answered not found for their user, rather than that the conversation is gone', async () => {
    window.localStorage.setItem('tightbeam-chat.person', JSON.stringify({ id: 'bo', displayName: 'Bo',
      gateway: target.gateway, sessionKey: target.sessionKey }));
    try {
      vi.stubGlobal('fetch', unavailableGatewayFetch({ ...target, restHumanSendEnabled: true } as typeof target, 404, ['bo']));
      vi.stubGlobal('WebSocket', InertWebSocket);
      render(<RuntimeEntry />);
      expect(await screen.findByText(/Tightbeam answered “not found” when the user “bo” opened this conversation/)).toBeTruthy();
      expect(screen.queryByText('This conversation no longer exists.')).toBeNull();
    } finally {
      window.localStorage.clear();
    }
  });

  it('tells a person whose link names no Tightbeam user to ask for one, and never opens the conversation as the owner', async () => {
    window.localStorage.setItem('tightbeam-chat.person', JSON.stringify({ id: 'carol-33cc44', displayName: 'Carol',
      gateway: target.gateway, sessionKey: target.sessionKey }));
    try {
      const fetchMock = unavailableGatewayFetch({ ...target, restHumanSendEnabled: true } as typeof target);
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal('WebSocket', InertWebSocket);
      render(<RuntimeEntry />);
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain("Carol isn't a Tightbeam user yet");
      expect(alert.textContent).toContain('add the user “carol-33cc44” in Tightbeam');
      expect(screen.queryByRole('textbox', { name: /message to/i })).toBeNull();
      expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/__chat/api/sessions/'))).toBe(false);
      // Chat only reads users; it never asks the Gateway to make one.
      expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/agent/dispatch'))).toBe(false);
    } finally {
      window.localStorage.clear();
    }
  });

  it('keeps Chat available and reports a local routing error when a linked target has no mapping', async () => {
    window.history.replaceState({}, '', '/?gateway=https%3A%2F%2Fother.example&session=agent%3Aother%2Fchat');
    const fetchMock = unavailableGatewayFetch(target, 503);
    vi.stubGlobal('fetch', fetchMock);

    render(<RuntimeEntry />);

    expect(await screen.findByRole('textbox', { name: /message to/i })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe("Some history couldn't load");
    expect(screen.getByText('Details', { selector: 'summary' }).closest('details')?.open).toBe(false);
    fireEvent.click(screen.getByText('Details', { selector: 'summary' }));
    expect(screen.getAllByText(/No Gateway access is provisioned for the selected conversation/).length).toBeGreaterThan(0);
    expect(screen.getByRole('log')).toBeTruthy();
    expect(screen.queryByText('https://other.example')).toBeNull();
    expect(screen.queryByText('agent:other/chat')).toBeNull();
    expect(screen.queryByText(target.gateway)).toBeNull();
    expect(screen.queryByRole('button', { name: /sign in|pair/i })).toBeNull();
    expect(fetchMock.mock.calls[0][0]).toBe('/chat-config.json');
    const request = new URL(String(fetchMock.mock.calls[1][0]), window.location.href);
    expect(request.searchParams.get('gateway')).toBe('https://other.example');
    expect(fetchMock.mock.calls.some(([input]) =>
      new URL(String(input), window.location.href).pathname.endsWith('/turns'))).toBe(false);
  });

  it('keeps linked selection private while its session endpoint is unavailable', async () => {
    const linkedSession = 'agent:example/linked-chat';
    window.history.replaceState({}, '', `/?gateway=${encodeURIComponent(target.gateway)}&session=${encodeURIComponent(linkedSession)}`);
    const fetchMock = unavailableGatewayFetch(target);
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', InertWebSocket);

    render(<RuntimeEntry />);

    expect(await screen.findByRole('textbox', { name: /message to/i })).toBeTruthy();
    expect(await screen.findByText('Reconnecting…')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('log')).toBeTruthy();
    expect(screen.queryByText(linkedSession)).toBeNull();
    expect(screen.queryByText(target.sessionKey)).toBeNull();
    expect(fetchMock.mock.calls[0][0]).toBe('/chat-config.json');
    const request = new URL(String(fetchMock.mock.calls[1][0]), window.location.href);
    expect(request.pathname).toBe(`/__chat/api/sessions/${encodeURIComponent(linkedSession)}`);
    expect(request.searchParams.get('gateway')).toBe(target.gateway);
  });

  it('does not expose linked target identity when service configuration cannot load', async () => {
    const linkedGateway = 'https://other.example:9443';
    const linkedSession = 'agent:other/chat';
    window.history.replaceState({}, '', `/?gateway=${encodeURIComponent(linkedGateway)}&session=${encodeURIComponent(linkedSession)}`);
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new Error('offline')));

    render(<RuntimeEntry />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('no configured identity');
    expect(alert.querySelector('details')?.open).toBe(false);
    expect(alert.querySelector('details')?.textContent).toContain('could not be loaded');
    expect(screen.queryByText(linkedGateway)).toBeNull();
    expect(screen.queryByText(linkedSession)).toBeNull();
  });

  it('shows a plain empty state when runtime configuration has no usable target', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ gateway: 'file:///tmp' }));
    vi.stubGlobal('fetch', fetchMock);

    render(<RuntimeEntry />);

    expect(await screen.findByText('No conversation is available.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: /sign in|pair/i })).toBeNull();
  });
});
