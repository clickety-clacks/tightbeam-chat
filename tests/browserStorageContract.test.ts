import { afterEach, describe, expect, it } from 'vitest';
import contract from '../scripts/chat-storage-contract.json';
import { recordSeenReleaseVersion, unseenReleaseNotes } from '../src/releaseNotes';
import { readRememberedSubmitterDisplayName, writeRememberedSubmitterDisplayName } from '../src/submitterAttribution';
import { readDismissedPrompt, storeDismissedPrompt } from '../src/TightbeamChat';
import { readChatPerson, writeChatPerson } from '../src/personLink';
import { readHidden, writeHidden } from '../src/WorkItemStrip';
import { readRecent, readReplies, readRoster, readUi, storageScope, writeRecent, writeReplies, writeRoster, writeUi } from '../examples/tuner/storage';

// Readers' browsers already hold these. Each entry must still be read as meant and written the same way.
// Changing one changes the contract file, which the release tag job requires the notes to declare.
const store = window.localStorage;
const ada = { id: 'ada-7f3c01', displayName: 'Ada Lovelace', gateway: 'https://gateway.example', sessionKey: 'agent:example:main' };
const scope = storageScope('https://gateway.example', 'ada-7f3c01');
const stored = (key: string) => JSON.parse(contract.find(item => item.key === key)!.value);
const tunerUi = stored('tightbeam-tuner.ui');
const tunerRecent = stored(`tightbeam-tuner.recent:${scope}`);
const tunerRoster = stored(`tightbeam-tuner.roster:${scope}`);
const tunerReplies = stored(`tightbeam-tuner.replies:${scope}`);
const check: Record<string, { reads(): void; writes(): void }> = {
  'tightbeam-chat.submitter.display-name': {
    reads: () => expect(readRememberedSubmitterDisplayName(store)).toBe('Ada Lovelace'),
    writes: () => { writeRememberedSubmitterDisplayName(store, 'Ada Lovelace'); },
  },
  'tightbeam-chat.person': {
    reads: () => expect(readChatPerson(store)).toEqual(ada),
    writes: () => { writeChatPerson(store, ada); },
  },
  'tightbeam-chat.release-notes.seen-version': {
    reads: () => expect(unseenReleaseNotes(store, 'v0.1.114',
      [{ version: 'v0.1.114', items: [{ title: 'T', description: 'D' }] }])).toEqual([]),
    writes: () => { recordSeenReleaseVersion(store, 'v0.1.114'); },
  },
  'tb-chat-work-items-hidden': {
    reads: () => expect(readHidden()).toBe(true),
    writes: () => writeHidden(true),
  },
  'tb-chat:dismissed-prompt:agent%3Aexample%3Amain': {
    reads: () => expect(readDismissedPrompt('agent:example:main')).toBe(true),
    writes: () => storeDismissedPrompt('agent:example:main', true),
  },
  // Tuner on the web. Each value spells out what it holds, so a decoder that drops a field fails here.
  'tightbeam-tuner.ui': {
    reads: () => expect(readUi(store)).toEqual({ sidebarOpen: false, sections: { replies: true, recent: false, agents: true },
      collapsed: ['agent:example:main'], archetypes: ['default'] }),
    writes: () => writeUi(store, tunerUi),
  },
  'tightbeam-tuner.release-notes.seen-version': {
    reads: () => expect(unseenReleaseNotes(store, 'v0.1.155',
      [{ version: 'v0.1.155', items: [{ title: 'T', description: 'D' }] }], 'tuner-web')).toEqual([]),
    writes: () => { recordSeenReleaseVersion(store, 'v0.1.155', 'tuner-web'); },
  },
  [`tightbeam-tuner.recent:${scope}`]: {
    reads: () => expect(readRecent(store, scope)).toEqual(['agent:example:helper', 'agent:example:main']),
    writes: () => writeRecent(store, scope, tunerRecent),
  },
  [`tightbeam-tuner.roster:${scope}`]: {
    reads: () => {
      const roster = readRoster(store, scope);
      expect(roster?.incompleteCount).toBe(1);
      expect(roster?.agents.map(agent => [agent.displayName, agent.parent, agent.harness, agent.effort])).toEqual([
        ['Release coordinator', null, 'claude', 'high'], ['Docs writer', 'agent:example:main', 'codex', null]]);
    },
    writes: () => writeRoster(store, scope, tunerRoster),
  },
  [`tightbeam-tuner.replies:${scope}`]: {
    reads: () => {
      const replies = readReplies(store, scope);
      expect(replies?.latestReply).toEqual({ 'agent:example:helper': 12 });
      expect(replies?.serverMarker['agent:example:helper']).toEqual({ marker: 9, updatedAt: 1764990000000 });
      expect(replies?.pending['cid-2']).toEqual({ sessionKey: 'agent:example:main', acceptedAt: 1765000100000, promptSeq: 8,
        assistantAtAcceptance: 7 });
      expect(replies?.watermarks).toEqual({ 'agent:example:helper': 12, 'agent:example:main': 8 });
      expect(replies).toEqual(tunerReplies);
    },
    writes: () => writeReplies(store, scope, tunerReplies),
  },
};

afterEach(() => store.clear());

describe('browser storage contract', () => {
  it('covers exactly the contracted entries', () => {
    expect(contract.map(item => item.key).sort()).toEqual(Object.keys(check).sort());
  });

  it.each(contract)('reads and writes $key as stored', ({ key, value }) => {
    store.setItem(key, value);
    check[key].reads();
    store.clear();
    check[key].writes();
    expect(store.getItem(key)).toBe(value);
  });
});
