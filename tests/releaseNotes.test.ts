import { describe, expect, it } from 'vitest';
import {
  compareChatVersions, recordSeenReleaseVersion, releaseNotesForBuild, SEEN_RELEASE_VERSION_KEY,
  TUNER_SEEN_RELEASE_VERSION_KEY,
  unseenReleaseNotes, type ReleaseNotesEntry,
} from '../src/releaseNotes';

const notes: readonly ReleaseNotesEntry[] = [
  { version: 'v0.1.25', items: [{ title: 'Older', description: 'An earlier change.' }] },
  { version: 'v0.1.26', items: [{ title: 'Middle', description: 'A middle change.' }] },
  { version: 'v0.1.27', items: [{ title: 'Previous', description: 'A previous change.' }] },
  { version: 'v0.1.28', items: [{ title: 'Current', description: 'A current change.' }] },
];

function memoryStorage(initial?: Record<string, string>) {
  const values = new Map(Object.entries(initial ?? {}));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

describe('release notes versions and browser record', () => {
  it('compares and filters numeric release versions', () => {
    expect(compareChatVersions('v0.10.0', 'v0.2.9')).toBeGreaterThan(0);
    expect(releaseNotesForBuild('v0.1.26', notes).map((entry) => entry.version))
      .toEqual(['v0.1.26', 'v0.1.25']);
    expect(releaseNotesForBuild(null, notes).map((entry) => entry.version))
      .toEqual(['v0.1.28', 'v0.1.27', 'v0.1.26', 'v0.1.25']);
  });

  it('shows only the current release for a first visit and all skipped releases newest first', () => {
    expect(unseenReleaseNotes(memoryStorage(), 'v0.1.28', notes)?.map((entry) => entry.version))
      .toEqual(['v0.1.28']);
    const seenOlder = memoryStorage({ [SEEN_RELEASE_VERSION_KEY]: 'v0.1.24' });
    expect(unseenReleaseNotes(seenOlder, 'v0.1.28', notes)?.map((entry) => entry.version))
      .toEqual(['v0.1.28', 'v0.1.27', 'v0.1.26', 'v0.1.25']);
    expect(unseenReleaseNotes(memoryStorage({ [SEEN_RELEASE_VERSION_KEY]: 'v0.1.28' }), 'v0.1.27', notes))
      .toEqual([]);
    expect(unseenReleaseNotes(memoryStorage(), null, notes)).toBeNull();
  });

  it('shows each platform its own items, and skips a release with none without losing or repeating notes', () => {
    const item = (title: string, platforms?: ('chat' | 'tuner-web')[]) => ({ title, description: 'D', ...(platforms ? { platforms } : {}) });
    const tagged: readonly ReleaseNotesEntry[] = [
      { version: 'v0.1.26', items: [item('Both'), item('Chat', ['chat']), item('Tuner', ['tuner-web'])] },
      { version: 'v0.1.27', items: [item('Tuner only', ['tuner-web'])] },
      { version: 'v0.1.28', items: [item('Next')] },
    ];
    const titles = (entries: readonly ReleaseNotesEntry[] | null) => entries?.map((entry) => entry.items.map(({ title }) => title));
    expect(titles(releaseNotesForBuild('v0.1.27', tagged))).toEqual([['Both', 'Chat']]);
    expect(titles(releaseNotesForBuild('v0.1.27', tagged, 'tuner-web'))).toEqual([['Tuner only'], ['Both', 'Tuner']]);

    const storage = memoryStorage({ [SEEN_RELEASE_VERSION_KEY]: 'v0.1.25' });
    // The running release has nothing for Chat, but an earlier unseen one does.
    expect(titles(unseenReleaseNotes(storage, 'v0.1.27', tagged))).toEqual([['Both', 'Chat']]);
    recordSeenReleaseVersion(storage, 'v0.1.26');
    expect(unseenReleaseNotes(storage, 'v0.1.27', tagged)).toEqual([]);
    expect(storage.getItem(SEEN_RELEASE_VERSION_KEY)).toBe('v0.1.26');
    expect(titles(unseenReleaseNotes(storage, 'v0.1.28', tagged))).toEqual([['Next']]);

    // Closing the notes on the root page leaves Tuner's own items to be shown there, once.
    recordSeenReleaseVersion(storage, 'v0.1.27');
    expect(titles(unseenReleaseNotes(storage, 'v0.1.27', tagged, 'tuner-web'))).toEqual([['Tuner only']]);
    recordSeenReleaseVersion(storage, 'v0.1.27', 'tuner-web');
    expect(storage.getItem(TUNER_SEEN_RELEASE_VERSION_KEY)).toBe('v0.1.27');
    expect(unseenReleaseNotes(storage, 'v0.1.27', tagged, 'tuner-web')).toEqual([]);

    // A browser from before Tuner's own record continues from the shared one.
    expect(titles(unseenReleaseNotes(memoryStorage({ [SEEN_RELEASE_VERSION_KEY]: 'v0.1.25' }), 'v0.1.27', tagged, 'tuner-web')))
      .toEqual([['Tuner only'], ['Both', 'Tuner']]);
  });

  it('fails closed when browser storage cannot be read or written and preserves a higher seen version', () => {
    const unreadable = { ...memoryStorage(), getItem: () => { throw new Error('blocked'); } };
    const unwritable = { ...memoryStorage(), setItem: () => { throw new Error('blocked'); } };
    expect(unseenReleaseNotes(unreadable, 'v0.1.28', notes)).toBeNull();
    expect(unseenReleaseNotes(unwritable, 'v0.1.28', notes)).toBeNull();

    const storage = memoryStorage({ [SEEN_RELEASE_VERSION_KEY]: 'v0.1.29' });
    expect(recordSeenReleaseVersion(storage, 'v0.1.28')).toBe(true);
    expect(storage.getItem(SEEN_RELEASE_VERSION_KEY)).toBe('v0.1.29');
  });
});
