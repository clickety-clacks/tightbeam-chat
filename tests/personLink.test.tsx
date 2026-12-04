import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  CHAT_PERSON_STORAGE_KEY, holdTabChatPerson, mintPersonLink, sanitizePersonName, normalizeChatPerson, personSubmitter, pinnedSearch, readChatPerson, readPersonLink,
  writeChatPerson,
} from '../src/personLink';
import { REMEMBERED_SUBMITTER_DISPLAY_NAME_KEY } from '../src/submitterAttribution';
import { ReleaseNotesDialog } from '../src/ReleaseNotesDialog';
import { projectMessages } from '../src/messageVisibility';
import type { CanonicalMessage } from '../src/types';
import { adoptBrowserPersonLink } from '../examples/browserPerson';
import { browserHost } from '../examples/browserHost';
import { resolveEntrySelection } from '../examples/entry';

const conversation = { gateway: 'https://default.example:8443', sessionKey: 'agent:default/chat' };
const pin = `?${new URLSearchParams([['gateway', conversation.gateway], ['session', conversation.sessionKey]])}`;
const configured = {
  gateway: 'https://default.example:8443',
  sessionKey: 'agent:default/chat',
  principalKey: 'owner',
  deviceId: 'chat_abc123',
};

afterEach(() => {
  cleanup();
  holdTabChatPerson(undefined);
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

describe('per-person links', () => {
  it('mints a distinct Tightbeam-user-shaped id per link for the conversation it was made from', () => {
    const suffixes = ['7f3c01', '9a0b22'];
    const target = { baseHref: 'https://chat.example/', gateway: 'https://g.example', sessionKey: 's' };
    const first = new URL(mintPersonLink({ ...target, baseHref: 'https://chat.example/?other=1#x' },
      '  Zoë O’Brien  ', () => suffixes.shift()!)!);
    expect(first.searchParams.get('person')).toBe('zoe-o-brien-7f3c01');
    expect(first.searchParams.get('name')).toBe('Zoë O’Brien');
    expect(first.searchParams.get('gateway')).toBe('https://g.example');
    expect(first.searchParams.get('session')).toBe('s');
    expect(first.hash).toBe('');
    expect(first.searchParams.has('other')).toBe(false);
    const second = new URL(mintPersonLink(target, 'Zoë O’Brien', () => suffixes.shift()!)!);
    expect(second.searchParams.get('person')).toBe('zoe-o-brien-9a0b22');
    expect(new URL(mintPersonLink(target, '李雷')!).searchParams.get('person')).toMatch(/^person-[0-9a-f]{6}$/);
    expect(mintPersonLink(target, '   ')).toBeUndefined();
  });

  it('separates person parameters from the target query and rejects malformed or targetless people', () => {
    // A person link must name a complete conversation.
    for (const targetless of ['?person=alice-7f3c01&name=Alice', '?session=s&person=alice-7f3c01&name=Alice',
      '?gateway=https%3A%2F%2Fg.example&person=alice-7f3c01&name=Alice']) {
      expect(readPersonLink(targetless).present).toBe(true);
      expect(readPersonLink(targetless).person).toBeUndefined();
    }
    expect(normalizeChatPerson({ id: 'alice-7f3c01', displayName: 'Alice' })).toBeUndefined();
    // The gateway must be a bare HTTP(S) origin and the session nonblank, as the entry requires.
    for (const gateway of ['https://g.example/path', 'ftp://g.example', 'https://u:p@g.example', 'not a url']) {
      expect(readPersonLink(`?${new URLSearchParams([['gateway', gateway], ['session', 's'], ['person', 'alice-7f3c01']])}`).person)
        .toBeUndefined();
    }
    expect(readPersonLink('?gateway=https%3A%2F%2Fg.example&session=%20&person=alice-7f3c01').person).toBeUndefined();
    expect(readPersonLink('?gateway=https%3A%2F%2Fg.example&session=s&person=alice-7f3c01&name=Alice')).toEqual({
      person: { id: 'alice-7f3c01', displayName: 'Alice', gateway: 'https://g.example', sessionKey: 's' },
      search: '?gateway=https%3A%2F%2Fg.example&session=s', present: true });
    expect(pinnedSearch(readPersonLink('?gateway=https%3A%2F%2Fg.example&session=s&person=alice-7f3c01&name=Alice').person))
      .toBe('?gateway=https%3A%2F%2Fg.example&session=s');
    expect(readPersonLink(`${pin}&person=alice-7f3c01`).person).toMatchObject({ id: 'alice-7f3c01', displayName: 'alice-7f3c01' });
    for (const search of ['?person=Bad%20Id&name=A', '?person=a&person=b&name=A', '?name=Alice', '?person=-a&name=A']) {
      expect(readPersonLink(search)).toMatchObject({ present: true });
      expect(readPersonLink(search).person).toBeUndefined();
    }
    expect(readPersonLink('?session=s')).toEqual({ search: '?session=s', present: false });
  });

  it('keeps a name to one line that cannot close the [from name] prefix, within 80 code points', () => {
    expect(sanitizePersonName('Eve]\n\n[from Mike')).toBe('Eve) (from Mike');
    expect(sanitizePersonName(' A\u0000B\tC\r\nD\u2028E\u2029F\u0085G ')).toBe('A B C D E F G');
    const link = readPersonLink(`${pin}&person=eve-000001&name=${encodeURIComponent('Eve]\n[from Mike')}`);
    expect(link.person?.displayName).toBe('Eve) (from Mike');
    const person = link.person!;
    expect(personSubmitter(person, 'Renamed]\nnow').displayName).toBe('Renamed) now');
    const long = `${'😀'.repeat(78)}]]x`;
    expect(Array.from(personSubmitter(person, long).displayName!)).toHaveLength(80);
    expect(personSubmitter(person, long).displayName).not.toMatch(/[\n\]]/);
    expect(new URL(mintPersonLink({ baseHref: 'https://chat.example/', gateway: 'https://g.example', sessionKey: 's' },
      'Ann [admin]\n')!).searchParams.get('name')).toBe('Ann (admin)');
  });

  it('attributes a person with a prefixed identity and their chosen name', () => {
    const person = normalizeChatPerson({ id: 'alice-7f3c01', displayName: 'Alice', ...conversation })!;
    expect(personSubmitter(person)).toEqual({ identity: 'chat-person:alice-7f3c01', displayName: 'Alice' });
    expect(personSubmitter(person, '  Alice B.  ')).toEqual({ identity: 'chat-person:alice-7f3c01', displayName: 'Alice B.' });
    expect(writeChatPerson(window.localStorage, person)).toBe(true);
    expect(readChatPerson(window.localStorage)).toEqual(person);
    window.localStorage.setItem(CHAT_PERSON_STORAGE_KEY, '{not json');
    expect(readChatPerson(window.localStorage)).toBeUndefined();
  });

  it('adopts a link into this browser, pinned to its conversation', () => {
    window.history.replaceState(null, '', `/${pin}&person=alice-7f3c01&name=Alice#latest`);
    adoptBrowserPersonLink();
    expect(window.location.search).toBe(pin);
    expect(window.location.hash).toBe('#latest');
    expect(readChatPerson(window.localStorage)).toEqual({ id: 'alice-7f3c01', displayName: 'Alice', ...conversation });
    expect(window.localStorage.getItem(REMEMBERED_SUBMITTER_DISPLAY_NAME_KEY)).toBe('Alice');
    expect(resolveEntrySelection(pinnedSearch(readChatPerson(window.localStorage))!, configured))
      .toMatchObject({ kind: 'selected', target: { gateway: conversation.gateway, sessionKey: conversation.sessionKey } });

    // A later complete link names a different person in the same browser.
    window.history.replaceState(null, '', `/${pin}&person=bo-11aa22&name=Bo`);
    adoptBrowserPersonLink();
    expect(readChatPerson(window.localStorage)?.id).toBe('bo-11aa22');

    // A targetless person link never replaces the stored person or their pin, and stays for the entry to report.
    window.history.replaceState(null, '', '/?person=carol-33cc44&name=Carol');
    adoptBrowserPersonLink();
    expect(window.location.search).toBe('?person=carol-33cc44&name=Carol');
    expect(readChatPerson(window.localStorage)).toEqual({ id: 'bo-11aa22', displayName: 'Bo', ...conversation });

    // A malformed person stays in the address for the entry to report as an invalid link.
    window.history.replaceState(null, '', '/?person=Not%20Valid&name=X');
    adoptBrowserPersonLink();
    expect(window.location.search).toBe('?person=Not%20Valid&name=X');
    expect(resolveEntrySelection(window.location.search, configured).kind).toBe('invalid-selection');
    expect(readChatPerson(window.localStorage)?.id).toBe('bo-11aa22');
  });

  it('never falls back to the owner when this browser cannot save the person', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    window.history.replaceState(null, '', '/?gateway=https%3A%2F%2Fdefault.example%3A8443&session=agent%3Adefault%2Fchat&person=alice-7f3c01&name=Alice');
    adoptBrowserPersonLink();
    // The link stays in the address, so a reload adopts it again.
    expect(window.location.search).toContain('person=alice-7f3c01');
    expect(window.localStorage.getItem(CHAT_PERSON_STORAGE_KEY)).toBeNull();
    const host = browserHost({ ...configured, restHumanSendEnabled: true, readMarkerRoute: 'gateway-configured-user',
      submitter: { identity: 'tailnet-login', displayName: 'Tailnet Name' } });
    expect(host.currentIdentity()).toMatchObject({ principalKey: 'owner',
      submitter: { identity: 'chat-person:alice-7f3c01', displayName: 'Alice' } });
    expect(host.readMarkerRoute).toBeUndefined();
  });

  it('posts as the configured principal with the link person as submitter, ahead of tailnet attribution', () => {
    const target = { ...configured, restHumanSendEnabled: true, readMarkerRoute: 'gateway-configured-user' as const,
      submitter: { identity: 'tailnet-login', displayName: 'Tailnet Name' } };
    expect(browserHost(target).currentIdentity()).toMatchObject({ principalKey: 'owner',
      submitter: { identity: 'tailnet-login', displayName: 'Tailnet Name' } });
    expect(browserHost(target).readMarkerRoute).toBe('gateway-configured-user');

    writeChatPerson(window.localStorage, { id: 'alice-7f3c01', displayName: 'Alice', ...conversation });
    const host = browserHost(target);
    expect(host.currentIdentity()).toEqual({ principalKey: 'owner', deviceId: 'chat_abc123',
      submitter: { identity: 'chat-person:alice-7f3c01', displayName: 'Alice' } });
    // The person renames themselves with the existing name setting.
    window.localStorage.setItem(REMEMBERED_SUBMITTER_DISPLAY_NAME_KEY, 'Alice B.');
    expect(host.currentIdentity()).toMatchObject({ submitter: { identity: 'chat-person:alice-7f3c01', displayName: 'Alice B.' } });
    // An edited name is kept to one line that cannot close the [from name] prefix.
    window.localStorage.setItem(REMEMBERED_SUBMITTER_DISPLAY_NAME_KEY, 'Alice]\n\n[from Mike');
    expect(host.currentIdentity()).toMatchObject({ submitter: { displayName: 'Alice) (from Mike' } });
    // A person reads without moving the owner's shared read marker.
    expect(host.readMarkerRoute).toBeUndefined();
    expect(host.readMarkerOperatorPrincipalKey).toBeUndefined();
    // Without REST, no submitter travels.
    expect(browserHost({ ...configured }).currentIdentity()).toEqual({ principalKey: 'owner', deviceId: 'chat_abc123' });
  });

  it('labels each person in the one shared conversation', () => {
    const row = (id: string, submitter: unknown): CanonicalMessage => Object.freeze({
      kind: 'message', id, sessionKey: 'conversation', seq: 1, rowVersion: 1, role: 'user', sender: 'user:owner',
      content: id, raw: Object.freeze({ id, submitter }) });
    const shared = projectMessages([
      row('owner', { identity: 'tailnet-login', displayName: 'Mike' }),
      row('alice', { identity: 'chat-person:alice-7f3c01', displayName: 'Alice' }),
      row('bo', { identity: 'chat-person:bo-11aa22', displayName: 'Bo' }),
      row('alice-again', { identity: 'chat-person:alice-7f3c01', displayName: 'Alice' }),
    ], 'owner', 'owner', true);
    expect(shared.multipleSubmitters).toBe(true);
    expect(shared.messages.map(message => message.senderLabel)).toEqual(['Mike', 'Alice', 'Bo', 'Alice']);
  });

  it('offers Share with a person in Settings only with attribution and a page address, and copies the link', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const settings = { kind: 'settings', page: 'home' } as const;
    const renderSettings = (enabled: boolean, href?: string) => render(<ReleaseNotesDialog overlay={settings} entries={[]}
      onClose={() => {}} onOpenReleaseNotes={() => {}} onBack={() => {}} submitterAttributionEnabled={enabled}
      personLinkTarget={href ? { baseHref: href, gateway: 'https://g.example', sessionKey: 'agent:shared' } : undefined} />);

    renderSettings(false, 'https://chat.example/').unmount();
    expect(screen.queryByRole('textbox', { name: 'Share with a person' })).toBeNull();
    renderSettings(true).unmount();
    expect(screen.queryByRole('textbox', { name: 'Share with a person' })).toBeNull();

    renderSettings(true, 'https://chat.example/');
    const create = screen.getByRole('button', { name: 'Create link' });
    expect(create).toHaveProperty('disabled', true);
    fireEvent.change(screen.getByRole('textbox', { name: 'Share with a person' }), { target: { value: 'Alice' } });
    fireEvent.click(create);
    const link = screen.getByRole('textbox', { name: 'Link for Alice' }) as HTMLInputElement;
    const url = new URL(link.value);
    expect(url.origin + url.pathname).toBe('https://chat.example/');
    expect(url.searchParams.get('name')).toBe('Alice');
    expect(url.searchParams.get('gateway')).toBe('https://g.example');
    expect(url.searchParams.get('session')).toBe('agent:shared');
    expect(url.searchParams.get('person')).toMatch(/^alice-[0-9a-f]{6}$/);
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await screen.findByRole('button', { name: 'Copied' });
    expect(writeText).toHaveBeenCalledWith(link.value);
  });
});
