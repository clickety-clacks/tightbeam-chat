import type { SubmitterAttribution } from './types';
import { MAX_REMEMBERED_SUBMITTER_DISPLAY_NAME_LENGTH, nonemptySubmitterText } from './submitterAttribution';
import { canonicalGateway } from './gatewayOrigin';

/**
 * A person a Chat link names. The id is an existing Tightbeam user's id (Chat
 * never makes users), and the person's requests act as that user.
 */
export interface ChatPerson {
  readonly id: string;
  readonly displayName: string;
  /** The conversation the link was made from; the person stays on it. A person always has one. */
  readonly gateway: string;
  readonly sessionKey: string;
}

/** The conversation a per-person link opens. */
export interface PersonLinkTarget {
  readonly baseHref: string;
  readonly gateway: string;
  readonly sessionKey: string;
  /** The existing Tightbeam users a link can be made for. */
  readonly listUsers?: () => Promise<readonly string[]>;
  /**
   * Records in Tightbeam that the conversation is shared with a user, so an ordinary user can
   * read and post in it. Resolves 'unsupported' when this Tightbeam can't record shares yet.
   */
  readonly shareWith?: (userId: string) => Promise<'shared' | 'unsupported'>;
}

export const CHAT_PERSON_STORAGE_KEY = 'tightbeam-chat.person';
export const PERSON_LINK_PARAMETERS = Object.freeze(['person', 'name']);
/** Prefix naming a Tightbeam user in submitter records, distinct from tailnet logins. */
export const CHAT_PERSON_IDENTITY_PREFIX = 'user:';

/** A Tightbeam user id as Chat carries it: Tightbeam decides what ids exist, Chat needs one nonblank line. */
export function chatUserId(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' && value.trim() === value && !/\p{Cc}/u.test(value) ? value : undefined;
}

/**
 * Keeps a name to one line that cannot close the Gateway's `[from <name>]` prefix:
 * control characters and line breaks become spaces, and square brackets become parentheses.
 */
export function sanitizePersonName(value: string): string {
  return value.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').replace(/\[/g, '(').replace(/\]/g, ')')
    .replace(/\s+/g, ' ').trim();
}

function cappedName(value: unknown): string | undefined {
  const name = nonemptySubmitterText(typeof value === 'string' ? sanitizePersonName(value) : value);
  if (!name) return undefined;
  const characters = Array.from(name);
  return characters.length > MAX_REMEMBERED_SUBMITTER_DISPLAY_NAME_LENGTH
    ? characters.slice(0, MAX_REMEMBERED_SUBMITTER_DISPLAY_NAME_LENGTH).join('').trim() : name;
}

export function normalizeChatPerson(value: unknown): ChatPerson | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const id = chatUserId(record.id);
  const displayName = cappedName(record.displayName);
  if (!id || !displayName) return undefined;
  // The same checks the entry applies to a selected conversation, before anything is held or saved.
  const gateway = typeof record.gateway === 'string' ? canonicalGateway(record.gateway) : undefined;
  const sessionKey = typeof record.sessionKey === 'string' && record.sessionKey.trim() ? record.sessionKey : undefined;
  // A person link without a complete conversation would leave its person free to wander, so it is no person.
  if (!gateway || !sessionKey) return undefined;
  return Object.freeze({ id, displayName, gateway, sessionKey });
}

export interface PersonLinkSelection {
  /** The person the link names, when it names a valid one. */
  readonly person?: ChatPerson;
  /** The query with the person parameters removed, for target selection. */
  readonly search: string;
  /** Whether the query carried person parameters at all. */
  readonly present: boolean;
}

/** Separates a person link's parameters from the rest of a Chat URL query. */
export function readPersonLink(search: string): PersonLinkSelection {
  const params = new URLSearchParams(search);
  const present = PERSON_LINK_PARAMETERS.some(key => params.has(key));
  const ids = params.getAll('person');
  const names = params.getAll('name');
  const gateways = params.getAll('gateway');
  const sessions = params.getAll('session');
  const person = ids.length === 1 && names.length <= 1
    ? normalizeChatPerson({ id: ids[0], displayName: names[0] ?? ids[0],
      ...(gateways.length === 1 && sessions.length === 1 ? { gateway: gateways[0], sessionKey: sessions[0] } : {}) })
    : undefined;
  for (const key of PERSON_LINK_PARAMETERS) params.delete(key);
  const rest = params.toString();
  return { ...(person ? { person } : {}), search: rest ? `?${rest}` : '', present };
}

/** The query that selects a person's pinned conversation, when the person has one. */
export function pinnedSearch(person: ChatPerson | undefined): string | undefined {
  if (!person) return undefined;
  return `?${new URLSearchParams([['gateway', person.gateway], ['session', person.sessionKey]])}`;
}

export function personSubmitter(person: ChatPerson, displayName?: string): SubmitterAttribution {
  return Object.freeze({ identity: `${CHAT_PERSON_IDENTITY_PREFIX}${person.id}`,
    displayName: cappedName(displayName) ?? person.displayName });
}

export function readChatPerson(storage: Pick<Storage, 'getItem'>): ChatPerson | undefined {
  try {
    const stored = storage.getItem(CHAT_PERSON_STORAGE_KEY);
    return stored ? normalizeChatPerson(JSON.parse(stored)) : undefined;
  } catch {
    return undefined;
  }
}

export function writeChatPerson(storage: Pick<Storage, 'setItem'>, person: ChatPerson): boolean {
  try {
    storage.setItem(CHAT_PERSON_STORAGE_KEY, JSON.stringify(person));
    return true;
  } catch {
    return false;
  }
}

// The person adopted in this tab. It holds the identity when browser storage
// cannot, so a failed save never turns the person back into the owner.
let tabPerson: ChatPerson | undefined;

export function holdTabChatPerson(person: ChatPerson | undefined): void {
  tabPerson = person;
}

export function readBrowserChatPerson(): ChatPerson | undefined {
  if (tabPerson) return tabPerson;
  try {
    return typeof window === 'undefined' ? undefined : readChatPerson(window.localStorage);
  } catch {
    return undefined;
  }
}

/** Makes a link that opens one conversation as an existing Tightbeam user, shown with a name. */
export function mintPersonLink(target: PersonLinkTarget, userId: string, name?: string): string | undefined {
  const id = chatUserId(userId);
  const displayName = cappedName(name) ?? cappedName(userId);
  if (!id || !displayName) return undefined;
  const url = new URL(target.baseHref);
  url.hash = '';
  url.search = '';
  url.searchParams.set('gateway', target.gateway);
  url.searchParams.set('session', target.sessionKey);
  url.searchParams.set('person', id);
  url.searchParams.set('name', displayName);
  return url.toString();
}
