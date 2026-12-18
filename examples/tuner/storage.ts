import { repliesFrom, type RepliesState } from './replies';
import { rosterFrom, type TunerRoster } from './roster';

/**
 * What Tuner keeps in the browser. Every key is in Chat's storage contract, so a release that
 * renames one, or stops reading what earlier releases wrote, has to say so.
 */
export const UI_KEY = 'tightbeam-tuner.ui';
const RECENT_KEY = 'tightbeam-tuner.recent';
const ROSTER_KEY = 'tightbeam-tuner.roster';
const REPLIES_KEY = 'tightbeam-tuner.replies';

export type SectionName = 'replies' | 'recent' | 'agents';
export interface UiState {
  readonly sidebarOpen: boolean;
  readonly sections: Record<SectionName, boolean>;
  readonly collapsed: readonly string[];
  readonly archetypes: readonly string[];
}
export const defaultUi: UiState = { sidebarOpen: true, sections: { replies: true, recent: true, agents: true }, collapsed: [], archetypes: [] };

/** The per-reader part of a key: the Gateway and the Chat user. */
export const storageScope = (gateway: string, principalKey: string) => `${gateway}\u0000${principalKey}`;

function readStored<T>(store: Storage, key: string, decode: (value: unknown) => T | undefined): T | undefined {
  try {
    const text = store.getItem(key);
    return text === null ? undefined : decode(JSON.parse(text));
  } catch { return undefined; }
}
function writeStored(store: Storage, key: string, value: unknown) {
  try { store.setItem(key, JSON.stringify(value)); } catch { /* Storage is optional. */ }
}

const uiFrom = (value: unknown): UiState | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Partial<UiState>;
  return { sidebarOpen: row.sidebarOpen !== false,
    sections: { ...defaultUi.sections, ...(row.sections && typeof row.sections === 'object' ? row.sections : {}) },
    collapsed: Array.isArray(row.collapsed) ? row.collapsed.filter(item => typeof item === 'string') : [],
    archetypes: Array.isArray(row.archetypes) ? row.archetypes.filter(item => typeof item === 'string') : [] };
};
const stringList = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined;

export const readUi = (store: Storage) => readStored(store, UI_KEY, uiFrom);
export const writeUi = (store: Storage, ui: UiState) => writeStored(store, UI_KEY, ui);
export const readRecent = (store: Storage, scope: string) => readStored(store, `${RECENT_KEY}:${scope}`, stringList);
export const writeRecent = (store: Storage, scope: string, recent: readonly string[]) => writeStored(store, `${RECENT_KEY}:${scope}`, recent);
export const readRoster = (store: Storage, scope: string) => readStored(store, `${ROSTER_KEY}:${scope}`, rosterFrom);
export const writeRoster = (store: Storage, scope: string, roster: TunerRoster) => writeStored(store, `${ROSTER_KEY}:${scope}`, roster);
export const readReplies = (store: Storage, scope: string) => readStored(store, `${REPLIES_KEY}:${scope}`, repliesFrom);
export const writeReplies = (store: Storage, scope: string, replies: RepliesState) => writeStored(store, `${REPLIES_KEY}:${scope}`, replies);
