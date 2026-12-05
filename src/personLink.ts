import type { SubmitterAttribution } from './types';
import { MAX_REMEMBERED_SUBMITTER_DISPLAY_NAME_LENGTH, nonemptySubmitterText } from './submitterAttribution';
import { canonicalGateway } from './gatewayOrigin';

/**
 * A person a Chat link names. The id is their Tightbeam user id: Chat creates
 * that user, and the person's requests act as it.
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
  /** Creates the Tightbeam user a new link names; a link is offered only after it succeeds. */
  readonly createUser?: (userId: string) => Promise<void>;
}

export const CHAT_PERSON_STORAGE_KEY = 'tightbeam-chat.person';
export const PERSON_LINK_PARAMETERS = Object.freeze(['person', 'name']);
/** Prefix naming a Tightbeam user in submitter records, distinct from tailnet logins. */
export const CHAT_PERSON_IDENTITY_PREFIX = 'user:';

const personIdPattern = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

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
  const id = typeof record.id === 'string' ? record.id.trim().toLowerCase() : '';
  const displayName = cappedName(record.displayName);
  if (!personIdPattern.test(id) || !displayName) return undefined;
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

function slug(name: string): string {
  const base = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  return base || 'person';
}

function randomSuffix(): string {
  const bytes = new Uint8Array(3);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Mints a link that opens one conversation as a newly named person. Each call
 * gives a new id, so two people with the same name stay distinct.
 */
export function mintPersonLink(target: PersonLinkTarget, name: string, suffix: () => string = randomSuffix): string | undefined {
  const displayName = cappedName(name);
  if (!displayName) return undefined;
  const url = new URL(target.baseHref);
  url.hash = '';
  url.search = '';
  url.searchParams.set('gateway', target.gateway);
  url.searchParams.set('session', target.sessionKey);
  url.searchParams.set('person', `${slug(displayName)}-${suffix()}`);
  url.searchParams.set('name', displayName);
  return url.toString();
}

/** The user id a minted link names. */
export function personLinkUserId(link: string): string | undefined {
  try { return new URL(link).searchParams.get('person') ?? undefined; } catch { return undefined; }
}
