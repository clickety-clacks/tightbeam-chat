import entries from './release-notes.json';

/** Where Chat is running: the root page, or Tuner on the web. */
export type ReleaseNotesPlatform = 'chat' | 'tuner-web';

export interface ReleaseNoteItem {
  readonly title: string;
  readonly description: string;
  /** Where the item is shown. Absent means everywhere. */
  readonly platforms?: readonly ReleaseNotesPlatform[];
}

export interface ReleaseNotesEntry {
  readonly version: string;
  readonly items: readonly ReleaseNoteItem[];
}

export const RELEASE_NOTES = entries as readonly ReleaseNotesEntry[];
export const SEEN_RELEASE_VERSION_KEY = 'tightbeam-chat.release-notes.seen-version';
// Tuner on the web shares its origin with the root page but shows different items, so each records its own.
export const TUNER_SEEN_RELEASE_VERSION_KEY = 'tightbeam-tuner.release-notes.seen-version';

declare const __CHAT_RELEASE_VERSION__: string | null;

export function isChatVersion(value: unknown): value is string {
  return typeof value === 'string' && /^v\d+\.\d+\.\d+$/.test(value);
}

export const CHAT_RELEASE_VERSION = typeof __CHAT_RELEASE_VERSION__ === 'string' &&
  isChatVersion(__CHAT_RELEASE_VERSION__) ? __CHAT_RELEASE_VERSION__ : null;

function versionParts(version: string): readonly number[] {
  return version.slice(1).split('.').map(Number);
}

export function compareChatVersions(left: string, right: string): number {
  const leftParts = versionParts(left);
  const rightParts = versionParts(right);
  for (let index = 0; index < 3; index++) {
    if (leftParts[index] !== rightParts[index]) return leftParts[index] < rightParts[index] ? -1 : 1;
  }
  return 0;
}

function newestFirst(notes: readonly ReleaseNotesEntry[]): ReleaseNotesEntry[] {
  return [...notes].sort((left, right) => compareChatVersions(right.version, left.version));
}

/** The items shown on one platform, without the releases that have none there. */
function notesForPlatform(notes: readonly ReleaseNotesEntry[], platform: ReleaseNotesPlatform): ReleaseNotesEntry[] {
  return notes.map((entry) => ({ ...entry,
    items: entry.items.filter((item) => !item.platforms || item.platforms.includes(platform)) }))
    .filter((entry) => entry.items.length > 0);
}

function seenVersionKey(platform: ReleaseNotesPlatform): string {
  return platform === 'tuner-web' ? TUNER_SEEN_RELEASE_VERSION_KEY : SEEN_RELEASE_VERSION_KEY;
}

export function releaseNotesForBuild(
  version: string | null,
  notes: readonly ReleaseNotesEntry[] = RELEASE_NOTES,
  platform: ReleaseNotesPlatform = 'chat',
): ReleaseNotesEntry[] {
  return newestFirst(notesForPlatform(
    notes.filter((entry) => !version || compareChatVersions(entry.version, version) <= 0), platform));
}

function storageCanRoundTrip(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): boolean {
  const probeKey = `${SEEN_RELEASE_VERSION_KEY}.probe.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  const probeValue = 'available';
  try {
    storage.setItem(probeKey, probeValue);
    const available = storage.getItem(probeKey) === probeValue;
    storage.removeItem(probeKey);
    return available;
  } catch {
    try { storage.removeItem(probeKey); } catch { /* Storage is unavailable. */ }
    return false;
  }
}

export function unseenReleaseNotes(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  currentVersion: string | null,
  notes: readonly ReleaseNotesEntry[] = RELEASE_NOTES,
  platform: ReleaseNotesPlatform = 'chat',
): ReleaseNotesEntry[] | null {
  if (!isChatVersion(currentVersion)) return null;
  try {
    let seenValue = storage.getItem(seenVersionKey(platform));
    if (seenValue === null && platform === 'tuner-web') {
      // Before Tuner had its own record it shared the root page's, which still says what an earlier visit saw.
      const shared = storage.getItem(SEEN_RELEASE_VERSION_KEY);
      if (isChatVersion(shared) && compareChatVersions(shared, currentVersion) < 0) seenValue = shared;
    }
    if (!storageCanRoundTrip(storage)) return null;
    const currentEntry = notes.find((entry) => entry.version === currentVersion);
    if (!currentEntry || !currentEntry.items.length) return null;
    if (seenValue === null) return notesForPlatform([currentEntry], platform);
    if (!isChatVersion(seenValue)) return null;
    if (compareChatVersions(seenValue, currentVersion) >= 0) return [];
    const seenVersion = seenValue;
    return newestFirst(notesForPlatform(notes.filter((entry) => compareChatVersions(entry.version, seenVersion) > 0 &&
      compareChatVersions(entry.version, currentVersion) <= 0), platform));
  } catch {
    return null;
  }
}

export function recordSeenReleaseVersion(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  currentVersion: string,
  platform: ReleaseNotesPlatform = 'chat',
): boolean {
  if (!isChatVersion(currentVersion)) return false;
  const key = seenVersionKey(platform);
  try {
    const previous = storage.getItem(key);
    const highest = isChatVersion(previous) && compareChatVersions(previous, currentVersion) > 0
      ? previous : currentVersion;
    storage.setItem(key, highest);
    return true;
  } catch {
    return false;
  }
}
