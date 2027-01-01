import { decisionPillColor, isOpenDecisionPill, decisionRaiser, isUserDecision, decisionAgentAncestors } from '../bin/decision-pills.mjs';
import crypto from 'node:crypto';
import { ActivitySummaryStore, summaryConfiguration, serveSummaries } from '../bin/activity-summaries.mjs';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TextDecoder } from 'node:util';

const MIME_TYPES = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.ico', 'image/x-icon'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
]);

const CHANGE_FEED_KEEPALIVE_INTERVAL_MS = 30_000;

function canonicalOrigin(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname ||
        value.includes('?') || value.includes('#') ||
        parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function decodeQEncodedWord(payload) {
  const bytes = [];
  for (let index = 0; index < payload.length; index++) {
    const character = payload[index];
    if (character === '_') {
      bytes.push(0x20);
    } else if (character === '=' && /^[0-9a-f]{2}$/i.test(payload.slice(index + 1, index + 3))) {
      bytes.push(Number.parseInt(payload.slice(index + 1, index + 3), 16));
      index += 2;
    } else {
      const byte = payload.charCodeAt(index);
      if (byte > 0x7f) throw new Error('Invalid encoded header value.');
      bytes.push(byte);
    }
  }
  return Uint8Array.from(bytes);
}

function decodeHeaderEncodedWords(value) {
  return value.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (encoded, charset, encoding, payload) => {
    try {
      const bytes = encoding.toLowerCase() === 'b'
        ? Buffer.from(payload, 'base64')
        : decodeQEncodedWord(payload);
      return new TextDecoder(charset, { fatal: true }).decode(bytes);
    } catch {
      return encoded;
    }
  });
}

function suppliedTailnetText(headers, headerName) {
  const header = headers[headerName];
  if (typeof header !== 'string') return undefined;
  const value = decodeHeaderEncodedWords(header).trim();
  return value || undefined;
}

function tailnetSubmitter(headers) {
  const identity = suppliedTailnetText(headers, 'tailscale-user-login');
  const displayName = suppliedTailnetText(headers, 'tailscale-user-name');
  if (!identity && !displayName) return undefined;
  return { identity: identity ?? null, displayName: displayName ?? null };
}

function gatewayBaseDirectory(environment) {
  if (environment.TIGHTBEAM_BASE_DIR !== undefined) return environment.TIGHTBEAM_BASE_DIR;
  if (environment.TIGHTBEAM_HOME !== undefined) return environment.TIGHTBEAM_HOME;
  return path.join(environment.HOME || os.homedir(), '.tightbeam');
}

function readGatewayDescriptor(baseDirectory) {
  try {
    const filename = path.join(baseDirectory, 'gateway.json');
    const descriptor = JSON.parse(fs.readFileSync(filename, 'utf8'));
    const token = typeof descriptor.cliToken === 'string' && descriptor.cliToken.length > 0
      ? descriptor.cliToken
      : '';
    let base;
    if (typeof descriptor.url === 'string' && descriptor.url.length > 0) {
      const normalized = descriptor.url.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:');
      base = canonicalOrigin(normalized);
    } else if (Number.isInteger(descriptor.port) && descriptor.port > 0 && descriptor.port <= 65535) {
      base = `http://127.0.0.1:${descriptor.port}`;
    }
    return { base, token };
  } catch {
    return undefined;
  }
}

function loadGatewayMap(environment, configuredGateway) {
  const gateways = new Map();
  if (environment.CHAT_GATEWAY_MAP_FILE === undefined) {
    const provisioned = readGatewayDescriptor(gatewayBaseDirectory(environment));
    if (configuredGateway && provisioned?.base === configuredGateway) {
      gateways.set(configuredGateway, { ...provisioned, available: Boolean(provisioned.token) });
    }
    return { valid: true, gateways };
  }

  let value;
  try {
    value = JSON.parse(fs.readFileSync(environment.CHAT_GATEWAY_MAP_FILE, 'utf8'));
  } catch {
    console.warn('CHAT_GATEWAY_MAP_FILE could not be read; mapped Gateway routing is unavailable.');
    return { valid: false, gateways };
  }
  if (!value || value.version !== 1 || !Array.isArray(value.gateways)) {
    console.warn('CHAT_GATEWAY_MAP_FILE has an invalid root structure; mapped Gateway routing is unavailable.');
    return { valid: false, gateways };
  }

  for (const [index, item] of value.gateways.entries()) {
    let keys;
    let reason;
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        typeof item.baseDir !== 'string' || !path.isAbsolute(item.baseDir)) {
      reason = 'invalid entry fields';
    } else {
      const origin = canonicalOrigin(item.origin);
      const aliases = item.aliases === undefined ? [] : item.aliases;
      if (!origin) reason = 'invalid origin';
      else if (!Array.isArray(aliases)) reason = 'aliases must be an array';
      else {
        keys = [origin];
        for (const alias of aliases) {
          const canonicalAlias = canonicalOrigin(alias);
          if (!canonicalAlias) {
            reason = 'invalid alias';
            break;
          }
          keys.push(canonicalAlias);
        }
        if (!reason && new Set(keys).size !== keys.length) reason = 'duplicate origin or alias';
        if (!reason && keys.some((key) => gateways.has(key))) reason = 'origin or alias is already mapped';
      }
    }
    if (reason || !keys) {
      console.warn(`Skipping CHAT_GATEWAY_MAP_FILE entry ${index + 1}: ${reason ?? 'invalid entry'}.`);
      continue;
    }

    const descriptor = readGatewayDescriptor(item.baseDir);
    const available = Boolean(descriptor?.token && keys.includes(descriptor.base));
    const entry = {
      base: available ? descriptor.base : undefined,
      token: available ? descriptor.token : '',
      available,
    };
    for (const key of keys) gateways.set(key, entry);
  }
  return { valid: true, gateways };
}

function loadRuntimeConfig(environment) {
  const publicOrigin = canonicalOrigin(environment.CHAT_PUBLIC_ORIGIN);
  const configuredGateway = canonicalOrigin(environment.CHAT_DEFAULT_GATEWAY_ORIGIN);
  const gatewayMap = loadGatewayMap(environment, configuredGateway);
  const workItemPillsEnabled = environment.CHAT_WORK_ITEM_PILLS !== '0';
  const scrollPinnedPromptsEnabled = environment.CHAT_SCROLL_PINNED_PROMPTS === '1';
  const longPromptClampEnabled = environment.CHAT_LONG_PROMPT_CLAMP !== '0';
  const gatewayOrigin = gatewayMap.valid && configuredGateway && gatewayMap.gateways.has(configuredGateway)
    ? configuredGateway
    : undefined;
  const sessionKey = typeof environment.CHAT_DEFAULT_SESSION_KEY === 'string'
    ? environment.CHAT_DEFAULT_SESSION_KEY
    : '';
  const principalKey = typeof environment.CHAT_DEFAULT_PRINCIPAL_KEY === 'string'
    ? environment.CHAT_DEFAULT_PRINCIPAL_KEY.trim()
    : '';
  const deviceId = gatewayOrigin && principalKey && sessionKey.trim()
    ? `chat_${crypto.createHash('sha256').update(`${gatewayOrigin}\0${principalKey}\0${sessionKey}`).digest('hex').slice(0, 24)}`
    : '';
  const configuredTarget = gatewayOrigin && sessionKey.trim()
    ? {
      gateway: gatewayOrigin,
      sessionKey,
      ...(principalKey ? { principalKey, deviceId, readMarkerRoute: 'gateway-configured-user' } : {}),
      ...(workItemPillsEnabled && principalKey ? { workItemPillsEnabled: true } : {}),
      ...(scrollPinnedPromptsEnabled ? { scrollPinnedPromptsEnabled: true } : {}),
      ...(longPromptClampEnabled ? { longPromptClampEnabled: true } : {}),
    }
    : {};

  return {
    publicOrigin,
    configuredTarget,
    operatorPrincipalKey: principalKey,
    gatewayOrigin,
    gatewayMapValid: gatewayMap.valid,
    gateways: gatewayMap.gateways,
    workItemPillsEnabled,
    sessionKey,
    principalKey,
    deviceId,
  };
}

/** Header and WebSocket query parameter naming the Tightbeam user a browser acts as. */
export const CHAT_USER_HEADER = 'x-tightbeam-chat-user';
export const CHAT_USER_PARAMETER = 'user';
// Tightbeam user ids are whatever Tightbeam accepted; Chat only needs one nonblank line.
function chatUserId(value) {
  return typeof value === 'string' && value.trim() === value && value !== '' && !/[\p{Cc}]/u.test(value) ? value : undefined;
}

/** The user an HTTP request names; the browser percent-encodes it so any user id fits a header. */
export function headerChatUser(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  try { return decodeURIComponent(value); } catch { return null; }
}

/**
 * The service configuration a request acts under. A person from a per-person link
 * names their own Tightbeam user, which then stands in for the configured principal
 * in every Gateway request; the Gateway decides what that user may do. Without a
 * named user nothing changes. A malformed or unusable name is refused rather than
 * acting as the owner.
 */
export function actingRuntime(runtime, supplied) {
  if (supplied === undefined) return runtime;
  if (!chatUserId(supplied)) return undefined;
  return { ...runtime, principalKey: supplied, operatorPrincipalKey: supplied, configuredPrincipalKey: runtime.principalKey };
}

function serviceReady(runtime) {
  return Boolean(runtime.gatewayMapValid && runtime.gatewayOrigin && runtime.gateways.has(runtime.gatewayOrigin) &&
    runtime.sessionKey.trim() && runtime.principalKey && runtime.deviceId);
}

function decodeSessionPath(value) {
  try {
    const sessionKey = decodeURIComponent(value);
    return sessionKey.trim() ? sessionKey : undefined;
  } catch {
    return undefined;
  }
}

function selectedGatewayOrigin(searchParams, defaultGatewayOrigin) {
  const values = searchParams.getAll('gateway');
  if (values.length > 1) return undefined;
  return values.length === 0 ? defaultGatewayOrigin : canonicalOrigin(values[0]);
}

const numberOrNull = (value) => Number.isFinite(value) ? value : null;
const textOrNull = (value) => typeof value === 'string' && value ? value : null;
const textList = (value) => Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];

// The Gateway's waiting names every user a question waits on; the browser only learns
// whether one of them is the reader.
function pillWaiting(value, principalKey) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.userIds)) return undefined;
  const { agent, event, time } = value;
  if (typeof agent !== 'boolean' || typeof event !== 'boolean' || typeof time !== 'boolean') return undefined;
  return { agent, event, time, you: Boolean(principalKey) && value.userIds.includes(principalKey) };
}

// Who wrote or confirmed part of a plan. An agent is kept by its session key, which the
// browser names the way it names holders; a user is only ever said to be the reader or
// another person, and a process only that it was automated. No user id reaches the browser.
function planAuthor(session, user, principalKey, process) {
  const bySession = textOrNull(session);
  const byUser = textOrNull(user);
  return {
    bySession,
    byYou: !bySession && Boolean(byUser) && byUser === principalKey,
    byPerson: !bySession && Boolean(byUser) && byUser !== principalKey,
    ...(process === undefined ? {} : { byProcess: !bySession && !byUser && Boolean(textOrNull(process)) }),
  };
}

const PLAN_STEP_STATUSES = new Set(['pending', 'done', 'failed']);
const PLAN_CONFIRMATION_KINDS = new Set(['attest', 'conditionFact', 'decisionRequest']);

const WITNESS_STATES = new Set(['awaiting', 'satisfied', 'contradicted', 'stale', 'unknown']);
const WITNESS_MODES = new Set(['occurrence', 'current']);
const WITNESS_AUTHORITIES = new Set(['runner', 'adapter', 'sentinel', 'artifact', 'review', 'decision']);
const WITNESS_ACCESS = new Set(['visible', 'withheld', 'unavailable', 'check']);
const WITNESS_REPORTERS = new Set(['agent', 'human', 'process']);
const witnessCount = (value) => Number.isSafeInteger(value) && value >= 0;
const witnessTime = (value) => value === null || witnessCount(value);

// The evidence a step asks for, in version 1 of the Gateway's field: the step's state, when
// and by what kind of author it was reported, and each result's state, source kind, time and
// whether its receipt may be opened. Only these named fields reach the browser. A field that
// is missing or of another type, a value not listed here, or a later version is sent on as
// unavailable, so the page never shows part of evidence it cannot read in full.
function pillWitness(value) {
  const unavailable = { unavailable: true };
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.v !== 1 || !textOrNull(value.incarnation) ||
      !WITNESS_STATES.has(value.state) || !witnessTime(value.reportedAt) || !Array.isArray(value.results)) return unavailable;
  const by = value.reportedBy;
  if (by !== null && !(by && typeof by === 'object' && WITNESS_REPORTERS.has(by.kind) &&
      (by.relation === 'you' || by.relation === 'other' || by.relation === null))) return unavailable;
  const results = [];
  for (const row of value.results) {
    if (!row || typeof row !== 'object' || !textOrNull(row.id) || !witnessCount(row.generation) || !witnessCount(row.bindingVersion) ||
        !WITNESS_MODES.has(row.mode) || !WITNESS_AUTHORITIES.has(row.authority) || !WITNESS_STATES.has(row.state) ||
        !(row.reason === null || typeof row.reason === 'string') || !witnessTime(row.asOf) || !WITNESS_ACCESS.has(row.access)) return unavailable;
    results.push({ id: row.id, generation: row.generation, bindingVersion: row.bindingVersion, mode: row.mode,
      authority: row.authority, state: row.state, reason: row.reason, asOf: row.asOf, access: row.access });
  }
  return { v: 1, incarnation: value.incarnation, state: value.state, reportedAt: value.reportedAt,
    reportedBy: by && { kind: by.kind, relation: by.relation }, results };
}

const WITNESS_BLOCK_ACCESS = new Set(['visible', 'withheld', 'unavailable']);
const REVIEW_VERDICTS = new Set(['reviewed-clean', 'changes-requested', 'verified', 'verification-failed']);
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Exact revisions: a repository and a full commit ID each. Undefined when any is not.
function witnessCommits(value) {
  if (!Array.isArray(value)) return undefined;
  const commits = [];
  for (const row of value) {
    if (!isRecord(row) || !textOrNull(row.repo) || typeof row.commit !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(row.commit)) return undefined;
    commits.push({ repo: row.repo, commit: row.commit });
  }
  return commits;
}

// One entry of an item's scoped evidence collection: which thing a step asks for, the
// version it was committed at, whether it still stands, and its state. A visible review of
// exact revisions also passes what was asked and the verdict that decided it: when, which
// verdict, the reviewer's kind and (for an agent) session key, and the revisions. Blocks the
// reader may not see pass their access alone. Manual references, files and every other kind
// of evidence stay behind. An entry that cannot be read in full is passed as unavailable.
function pillWitnessEntry(row) {
  const unavailable = { unavailable: true };
  if (!isRecord(row) || !textOrNull(row.stepId) || !textOrNull(row.incarnation) || !textOrNull(row.expectationId) ||
      !witnessCount(row.generation) || !witnessCount(row.bindingVersion) || !witnessCount(row.atVersion) ||
      typeof row.current !== 'boolean' || !WITNESS_STATES.has(row.state) || !(row.reason === null || typeof row.reason === 'string') ||
      !isRecord(row.declaration) || !WITNESS_BLOCK_ACCESS.has(row.declaration.access) ||
      !(row.observation === null || (isRecord(row.observation) && WITNESS_BLOCK_ACCESS.has(row.observation.access)))) return unavailable;
  const declaration = { access: row.declaration.access };
  if (declaration.access === 'visible' && row.declaration.kind === 'review.verdict') {
    const commits = witnessCommits(row.declaration.subject?.target?.commits);
    const want = row.declaration.want?.verdict;
    if (!commits || !REVIEW_VERDICTS.has(want)) return unavailable;
    declaration.review = { want, commits };
  }
  let observation = null;
  if (row.observation) {
    observation = { access: row.observation.access };
    if (observation.access === 'visible' && row.observation.authority === 'review') {
      const { at, verdict, by } = row.observation;
      // Evidence that is incomplete names no revisions: its list is empty.
      const commits = witnessCommits(row.observation.commits);
      if (!witnessCount(at) || !REVIEW_VERDICTS.has(verdict) || !commits ||
          !(by === null || (isRecord(by) && WITNESS_REPORTERS.has(by.kind) && (by.relation === 'you' || by.relation === 'other' || by.relation === null) &&
            (by.sessionKey === null || typeof by.sessionKey === 'string')))) return unavailable;
      observation.review = { at, verdict, commits, by: by && { kind: by.kind, relation: by.relation, sessionKey: textOrNull(by.sessionKey) } };
    }
  }
  return { stepId: row.stepId, incarnation: row.incarnation, expectationId: row.expectationId, generation: row.generation,
    bindingVersion: row.bindingVersion, atVersion: row.atVersion, current: row.current, state: row.state, reason: row.reason,
    declaration, observation };
}

// The work item's plan, as the plan contract describes it: ordered steps an agent wrote,
// the current step, each step's done or failed mark and who other than its agent confirmed it.
// Older Gateways send no plan; an unusable one is left out rather than shown in part.
function pillPlan(value, principalKey) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.steps)) return undefined;
  const steps = [];
  const ids = new Set();
  for (const step of value.steps) {
    const id = textOrNull(step?.id);
    if (!id || ids.has(id) || typeof step.title !== 'string') return undefined;
    ids.add(id);
    const author = planAuthor(step.updatedBySession, step.updatedByUser, principalKey);
    steps.push({
      id, title: step.title, status: PLAN_STEP_STATUSES.has(step.status) ? step.status : 'pending',
      failureReason: textOrNull(step.failureReason), updatedAt: numberOrNull(step.updatedAt),
      updatedBySession: author.bySession, updatedByYou: author.byYou, updatedByPerson: author.byPerson,
      // The agents and cards the Gateway records with the step, primary first. None on Gateways that record no such links.
      sessionKeys: [...new Set(textList(step.sessionKeys).filter(Boolean))], assignmentIds: [...new Set(textList(step.assignmentIds).filter(Boolean))],
      confirmations: (Array.isArray(step.confirmations) ? step.confirmations : [])
        // Every confirmation the Gateway sends seals the step, even one whose source is new here.
        .filter((row) => row && typeof row === 'object')
        .map((row) => ({
          kind: PLAN_CONFIRMATION_KINDS.has(row.sourceType) ? row.sourceType : null, at: numberOrNull(row.confirmedAt), summary: textOrNull(row.summary),
          ...planAuthor(row.confirmedBySession, row.confirmedByUser, principalKey, row.confirmedByProcess),
        })),
      // Only a step that says what would prove it carries evidence. Gateways without the field send none.
      ...(step.witness === undefined ? {} : { witness: pillWitness(step.witness) }),
    });
  }
  const author = planAuthor(value.updatedBySession, value.updatedByUser, principalKey);
  // Every step in progress, in the Gateway's order; an empty list says none is. A Gateway
  // that sends no list records at most the one current step.
  const legacy = textOrNull(value.currentStepId);
  const currentStepIds = [...new Set(Array.isArray(value.currentStepIds) ? textList(value.currentStepIds) : legacy ? [legacy] : [])]
    .filter((id) => ids.has(id));
  return {
    currentStepId: currentStepIds[0] ?? null, currentStepIds, updatedAt: numberOrNull(value.updatedAt),
    updatedBySession: author.bySession, updatedByYou: author.byYou, updatedByPerson: author.byPerson, steps,
  };
}

function pillWorkItem(value, principalKey) {
  if (!value || typeof value !== 'object' || typeof value.id !== 'string' || typeof value.title !== 'string') return undefined;
  const waiting = pillWaiting(value.waiting, principalKey);
  const plan = pillPlan(value.plan, principalKey);
  return {
    id: value.id, title: value.title, state: textOrNull(value.state), started: value.started === true,
    holders: textList(value.holders), failReason: textOrNull(value.failReason),
    ...(Array.isArray(value.activeTurnSeqs) && value.activeTurnSeqs.length <= 32 &&
      value.activeTurnSeqs.every((seq, index, all) => Number.isSafeInteger(seq) && seq > 0 && (index === 0 || all[index - 1] < seq))
      ? { activeTurnSeqs: value.activeTurnSeqs } : {}),
    ...(typeof value.running === 'boolean' ? { running: value.running } : {}),
    ...(waiting ? { waiting } : {}),
    ...('closeReason' in value ? { closeReason: textOrNull(value.closeReason) } : {}),
    ...(plan ? { plan } : {}),
    createdAt: numberOrNull(value.createdAt), rowVersion: numberOrNull(value.rowVersion),
  };
}

function pillWorkItemPage(body, principalKey) {
  if (!Array.isArray(body.items)) return undefined;
  const cursor = textOrNull(body.page?.oldestCursor);
  return { items: body.items.map((item) => pillWorkItem(item, principalKey)).filter(Boolean),
    oldestCursor: cursor, hasOlder: body.page?.hasMoreBefore === true && cursor !== null,
    ...(body.page?.partial === true ? { partial: true } : {}) };
}

/** How a card sits in the agent chain: the card it was opened under, the card it reviews, and what it is for. */
function pillCardLinks(card) {
  return {
    parentAssignmentId: textOrNull(card.parentAssignmentId), reviewsAssignmentId: textOrNull(card.reviewsAssignmentId),
    openedBySession: textOrNull(card.openedBySession), subject: textOrNull(card.subject),
    openedAt: numberOrNull(card.openedAt), closedAt: numberOrNull(card.closedAt),
    // How a closed card ended: completed, revoked or surrendered.
    outcome: textOrNull(card.outcome),
  };
}

const TRACE_EVENT_TYPES = new Set(['turn_start', 'turn_end', 'attest', 'wake_scheduled', 'wake_fired', 'wake_canceled']);
const TRACE_EVENT_LIMIT = 8;
const LAST_MESSAGE_CHARS = 600;

// Each read keeps only the fields a pill or the work item view shows. Prompts and
// histories that the Gateway sends with them never reach the browser, and the request's
// own text only when the reader opens that one item's record.
const WORK_ITEM_PILL_PROJECTIONS = {
  'work-item': (body, principalKey) => {
    const item = pillWorkItem(body.item, principalKey);
    return item && { item };
  },
  // The opened item's cards, with what the agent chain draws: who holds each, which card
  // opened it or is reviewed by it, what it is for and when it opened and closed.
  cards: (body, principalKey) => {
    const item = pillWorkItem(body.result?.workItem, principalKey);
    return item && Array.isArray(body.result.assignments) ? { item,
      deliveryOwner: textOrNull(body.result.workItem.deliveryOwnerSessionKey),
      cards: body.result.assignments.filter((card) => card && typeof card.id === 'string').map((card) => ({
        id: card.id, state: textOrNull(card.state), holderKey: textOrNull(card.holderKey),
        ...(Number.isSafeInteger(card.rowVersion) ? { rowVersion: card.rowVersion } : {}),
        ...pillCardLinks(card),
      })) } : undefined;
  },
  // What the reader opens Record to see: the request as written, its priority and when it was opened.
  record: (body) => {
    const item = body.result?.workItem;
    return item && typeof item.id === 'string' ? { record: {
      id: item.id, body: textOrNull(item.body), priority: numberOrNull(item.priority), createdAt: numberOrNull(item.createdAt),
      assignments: Array.isArray(body.result.assignments) ? body.result.assignments.length : null,
    } } : undefined;
  },
  // The newest entries of one step's evidence, newest first, and whether earlier ones exist.
  witnesses: (body) => body.schemaVersion === 1 && Array.isArray(body.items) && witnessCount(body.rowVersion) ? {
    rowVersion: body.rowVersion, entries: body.items.map(pillWitnessEntry), hasOlder: body.page?.hasMoreBefore === true,
  } : undefined,
  // The item's latest recorded activity, newest first: what happened, when and on which card.
  // Prompts, notes, files, commit references and mementos stay behind.
  trace: (body) => {
    const timeline = body.result?.timeline;
    if (!Array.isArray(timeline)) return undefined;
    const events = [];
    for (let at = timeline.length - 1; at >= 0 && events.length < TRACE_EVENT_LIMIT; at -= 1) {
      const row = timeline[at];
      if (!row || typeof row !== 'object' || !TRACE_EVENT_TYPES.has(row.type) || !Number.isFinite(row.at)) continue;
      events.push({
        type: row.type, at: row.at, assignmentId: textOrNull(row.assignmentId),
        ...(row.type === 'attest' ? { kind: textOrNull(row.kind), verdict: textOrNull(row.verdict) } : {}),
        ...(row.type === 'wake_scheduled' ? { dueAt: numberOrNull(row.dueAt) } : {}),
      });
    }
    return { events };
  },
  // The last thing one agent said in its own chat, shortened, as the way into that chat.
  'last-message': (body) => {
    if (!Array.isArray(body.items)) return undefined;
    for (let at = body.items.length - 1; at >= 0; at -= 1) {
      const row = body.items[at];
      if (!row || row.role !== 'assistant' || row.messageType === 'marker' || typeof row.content !== 'string' ||
          !row.content.trim() || (typeof row.sender === 'string' && row.sender.startsWith('process:'))) continue;
      const time = typeof row.at === 'string' ? Date.parse(row.at) : row.at;
      const said = row.content.trim();
      let text = said.slice(0, LAST_MESSAGE_CHARS);
      // A cut never lands inside a tag, so no part of one is shown.
      const tag = text.lastIndexOf('<');
      if (said.length > text.length && tag > text.lastIndexOf('>') && text.slice(0, tag).trim()) text = text.slice(0, tag).trimEnd();
      return { message: { text, clipped: said.length > text.length, at: numberOrNull(time) } };
    }
    return { message: null };
  },
  breathing: (body) => {
    const result = body.result;
    if (!result || typeof result !== 'object' || typeof result.reason !== 'string') return undefined;
    // A work item answers through the one open card that is doing something.
    const card = result.reason === 'open_assignment_lively' ? result.evidence?.assignment : undefined;
    const evidence = card?.evidence ?? result.evidence ?? {};
    const held = [evidence.assignment, ...(Array.isArray(evidence.openAssignments)
      ? evidence.openAssignments.map((row) => row?.evidence?.assignment) : [])];
    const turn = evidence.turn && { seq: numberOrNull(evidence.turn.seq), sessionKey: textOrNull(evidence.turn.sessionKey),
      assignmentId: textOrNull(evidence.turn.assignmentId), workItemId: textOrNull(evidence.turn.jobRef),
      startedAt: numberOrNull(evidence.turn.startedAt), endedAt: numberOrNull(evidence.turn.endedAt) };
    const wake = evidence.wake && { wakeId: textOrNull(evidence.wake.wakeId), sessionKey: textOrNull(evidence.wake.sessionKey),
      dueAt: numberOrNull(evidence.wake.dueAt), createdAt: numberOrNull(evidence.wake.createdAt) };
    return { reason: card?.reason ?? result.reason, holders: textList([...new Set(held.map((row) => row?.holderKey))]),
      ...(turn ? { turn } : {}), ...(wake ? { wake } : {}) };
  },
  wake: (body) => {
    const wake = body.item;
    return wake && typeof wake.wakeId === 'string' ? { wake: {
      wakeId: wake.wakeId, sessionKey: textOrNull(wake.sessionKey), state: textOrNull(wake.state),
      consumer: textOrNull(wake.consumer), creatorSessionKey: textOrNull(wake.creatorSessionKey),
      assignmentId: textOrNull(wake.assignmentId), workItemId: textOrNull(wake.workItemId),
      conditionKind: textOrNull(wake.conditionKind), conditionScope: textOrNull(wake.conditionScope),
      dueAt: numberOrNull(wake.dueAt), createdAt: numberOrNull(wake.createdAt), reason: textOrNull(wake.waitReason),
      rowVersion: numberOrNull(wake.rowVersion),
    } } : undefined;
  },
  assignment: (body) => {
    const card = body.item;
    return card && typeof card.id === 'string' ? { assignment: {
      id: card.id, state: textOrNull(card.state), workItemId: textOrNull(card.workItemId),
      holderKey: textOrNull(card.holderKey), rowVersion: numberOrNull(card.rowVersion),
      ...pillCardLinks(card),
    } } : undefined;
  },
  // One question, by its key. Only the reader's own may be shown as waiting on them.
  question: (body, principalKey) => {
    const row = body.item;
    if (!row || typeof row.id !== 'string') return undefined;
    const mine = row.kind === 'operator' || row.kind === 'statute' ||
      (!textOrNull(row.expecterSessionKey) && row.expecterUserId === principalKey);
    return { question: {
      id: row.id, mine, status: textOrNull(row.status), assignmentId: textOrNull(row.assignmentId),
      rowVersion: numberOrNull(row.rowVersion),
      ...(mine ? {
        question: textOrNull(row.question), raiserId: textOrNull(row.raiserId), raisedAt: numberOrNull(row.raisedAt),
        deadlineAt: numberOrNull(row.deadlineAt), options: (Array.isArray(row.options) ? row.options : [])
          .map((option) => typeof option === 'string' ? option : option?.label).filter((label) => typeof label === 'string'),
      } : {}),
    } };
  },
  turn: (body) => {
    const turn = body.item;
    return turn && Number.isSafeInteger(turn.seq) ? { turn: {
      seq: turn.seq, sessionKey: textOrNull(turn.sessionKey), status: textOrNull(turn.status),
      workItemId: textOrNull(turn.jobRef),
    } } : undefined;
  },
  'open-questions': (body, principalKey) => Array.isArray(body.result?.decisionRequests) ? {
    // The list is the reader's own; agent-to-agent questions in it are not theirs to answer.
    questions: body.result.decisionRequests.filter((row) => row && typeof row.id === 'string' &&
      (row.kind === 'operator' || row.kind === 'statute' ||
        (!textOrNull(row.expecterSessionKey) && row.expecterUserId === principalKey))).map((row) => ({
      id: row.id, question: textOrNull(row.question), assignmentId: textOrNull(row.assignmentId),
      raiserId: textOrNull(row.raiserId), raisedAt: numberOrNull(row.raisedAt), deadlineAt: numberOrNull(row.deadlineAt),
      options: (Array.isArray(row.options) ? row.options : [])
        .map((option) => typeof option === 'string' ? option : option?.label).filter((label) => typeof label === 'string'),
    })) } : undefined,
  // One page of the work items the reader can read that match a search, with their plans,
  // and where the next older page starts.
  search: (body, principalKey) => pillWorkItemPage(body, principalKey),
  // One page of the work items the reader can read, for searching them here on Gateways without search.
  collection: (body, principalKey) => pillWorkItemPage(body, principalKey),
  'agent-questions': (body) => Array.isArray(body.items) ? {
    questions: body.items.filter((row) => row && typeof row.id === 'string').map((row) => ({
      id: row.id, question: textOrNull(row.question), assignmentId: textOrNull(row.assignmentId),
      raiserSessionKey: textOrNull(row.raiserSessionKey), expecterSessionKey: textOrNull(row.expecterSessionKey),
      raisedAt: numberOrNull(row.raisedAt),
    })) } : undefined,
};

// Every route makes exactly one Gateway read, for one item, agent, turn or wait,
// for the reader's own questions, or for one page of the work items the reader can read,
// searched or not. An opened item's record and activity, and the latest message of an
// agent selected in it, are each one such read. Each is read as the reader; none lists the org.
function parseWorkItemPillsTarget(pathname, routeParams, principalKey) {
  const asUser = `asUser=${encodeURIComponent(principalKey)}`;
  const dispatch = (verb, params) => ({ dispatch: { verb, asUser: principalKey, params } });
  const route = /^\/__chat\/api\/pills\/([a-z-]+)(?:\/(.+))?$/.exec(pathname);
  if (!route) return undefined;
  const [, projection, rest] = route;
  if (projection === 'agent-questions' && rest === undefined) {
    const raisers = routeParams.map(([, value]) => value);
    if (!raisers.length || raisers.length > 20 || routeParams.some(([name, value]) => name !== 'raiser' || !value.trim())) return undefined;
    const query = new URLSearchParams([['asUser', principalKey], ['kind', 'agent'], ['status', 'open'], ['limit', '50'],
      ...raisers.map((raiser) => ['raiserSessionKey', raiser])]);
    return { projection, path: `/api/decision-requests?${query}` };
  }
  // One page of a search of the work items the reader can read, the latest page unless
  // `before` names an older one. Older Gateways refuse `q`; the browser then reads the
  // collection below, a page at a time, and matches it itself.
  if ((projection === 'search' || projection === 'collection') && rest === undefined) {
    const names = routeParams.map(([name]) => name);
    const allowed = projection === 'search' ? ['q', 'before'] : ['before'];
    if (names.some((name) => !allowed.includes(name)) || new Set(names).size !== names.length) return undefined;
    const q = routeParams.find(([name]) => name === 'q')?.[1].trim() ?? '';
    const before = routeParams.find(([name]) => name === 'before')?.[1];
    if ((projection === 'search' && !q) || before === '') return undefined;
    const query = new URLSearchParams([['asUser', principalKey]]);
    if (q) query.set('q', q);
    if (before) query.set('before', before);
    else if (projection === 'collection') query.set('tail', 'true');
    return { projection, searchable: projection === 'search', path: `/api/work-items?${query}` };
  }
  // One step's evidence from the item's one scoped collection, newest entries first.
  if (projection === 'witnesses' && rest !== undefined && !rest.includes('/')) {
    const id = decodeSessionPath(rest);
    const stepId = routeParams.length === 1 && routeParams[0][0] === 'stepId' ? routeParams[0][1] : '';
    if (!id || !stepId) return undefined;
    return { projection, path: `/api/work-items/${encodeURIComponent(id)}/witnesses?${new URLSearchParams([['asUser', principalKey], ['stepId', stepId]])}` };
  }
  const includeActivity = projection === 'work-item' && routeParams.length === 1 &&
    routeParams[0][0] === 'activeTurnSeqs' && routeParams[0][1] === 'true';
  if (routeParams.length && !includeActivity) return undefined;
  if (projection === 'open-questions' && rest === undefined) return { projection, ...dispatch('decision-requests', { status: 'open' }) };
  if (rest === undefined) return undefined;
  if (projection === 'breathing') {
    const [, targetKind, encodedId] = /^(work-item|assignment|session)\/([^/]+)$/.exec(rest) ?? [];
    const targetId = encodedId && decodeSessionPath(encodedId);
    return targetId ? { projection, ...dispatch('breathing', { targetKind, targetId }) } : undefined;
  }
  if (rest.includes('/')) return undefined;
  const id = decodeSessionPath(rest);
  if (!id) return undefined;
  if (projection === 'work-item') return { projection, includeActivity, path: `/api/work-items/${encodeURIComponent(id)}?${asUser}${includeActivity ? '&activeTurnSeqs=true' : ''}` };
  if (projection === 'wake') return { projection, path: `/api/wakes/${encodeURIComponent(id)}?${asUser}` };
  if (projection === 'assignment') return { projection, path: `/api/assignments/${encodeURIComponent(id)}?${asUser}` };
  if (projection === 'question') return { projection, path: `/api/decision-requests/${encodeURIComponent(id)}?${asUser}` };
  if (projection === 'cards' || projection === 'record') return { projection, ...dispatch('work-item-get', { workItemId: id }) };
  if (projection === 'trace') return { projection, ...dispatch('work-item-trace', { workItemId: id }) };
  if (projection === 'last-message') {
    return { projection, path: `/api/sessions/${encodeURIComponent(id)}/messages?${asUser}&limit=50&tail=true` };
  }
  if (projection === 'turn' && /^[1-9][0-9]*$/.test(id) && Number.isSafeInteger(Number(id))) {
    return { projection, path: `/api/turns/${id}?${asUser}` };
  }
  return undefined;
}

async function serveWorkItemPills(response, gateway, target, principalKey) {
  const reply = target.dispatch
    ? await gatewayRequest(gateway, '/agent/dispatch', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(target.dispatch)) })
    : await gatewayRequest(gateway, target.path);
  if ((target.includeActivity || target.searchable) && reply.status === 400) {
    try {
      if (JSON.parse(reply.body.toString('utf8'))?.error?.code === 'invalid_filter') {
        writeJson(response, 400, { error: { code: 'invalid_filter' } });
        return;
      }
    } catch { /* Use the normal refusal projection for an unusable body. */ }
  }
  if (reply.status !== 200) {
    writeJson(response, reply.status === 404 ? 404 : 502, { error: { code: reply.status === 404 ? 'not_found' : 'gateway_refused' } });
    return;
  }
  let projected;
  try { projected = WORK_ITEM_PILL_PROJECTIONS[target.projection](JSON.parse(reply.body.toString('utf8')), principalKey); }
  catch { /* Answered below as unusable Gateway data. */ }
  if (projected) writeJson(response, 200, projected);
  else writeJson(response, 502, { error: { code: 'gateway_unusable' } });
}

// Tuner reads the agent list, the reader's read markers and each conversation's newest
// message number, all as the configured principal. Each route makes one Gateway read, except
// plan usage, which joins the provider accounts with their capacity.
function parseTunerTarget(pathname, routeParams, principalKey) {
  if (!pathname.startsWith('/__chat/api/tuner/')) return undefined;
  const route = pathname.slice('/__chat/api/tuner/'.length);
  if (route === 'decision-pills' && routeParams.length === 0) return { kind: 'tuner-decision-pills' };
  if (route === 'roster' && routeParams.length === 0) {
    return { kind: 'tuner-roster', dispatch: { verb: 'inspect', asUser: principalKey, params: {} } };
  }
  if (route === 'plan-usage' && routeParams.length === 0) {
    const query = new URLSearchParams({ asUser: principalKey });
    return { kind: 'tuner-plan-usage', accountsPath: `/api/accounts?${query}`, capacityPath: `/api/capacity?${query}` };
  }
  if (route === 'message-sequences' && routeParams.length === 0) {
    return { kind: 'detail', path: `/api/session-message-sequences?${new URLSearchParams({ asUser: principalKey })}` };
  }
  if (route === 'read-markers' && routeParams.every(([name, value]) => name === 'after' && value) && routeParams.length <= 1) {
    const query = new URLSearchParams([['asUser', principalKey], ['limit', '500'], ...routeParams]);
    return { kind: 'detail', path: `/api/read-markers?${query}` };
  }
  return undefined;
}

// The agent list keeps only what Tuner shows: active agents, their names, parents,
// archetypes, current harness, model and effort, host, and the account an agent is pinned to.
export function projectTunerRoster(body) {
  const sessions = body?.result?.sessions;
  if (!Array.isArray(sessions)) return undefined;
  const agents = [];
  let incompleteCount = 0;
  for (const row of sessions) {
    if (!row || typeof row !== 'object' || typeof row.state !== 'string') { incompleteCount++; continue; }
    if (row.state !== 'active') continue;
    if (!nonEmptyText(row.sessionKey) || !nonEmptyText(row.displayName)) { incompleteCount++; continue; }
    agents.push({
      sessionKey: row.sessionKey,
      displayName: row.displayName,
      parent: textOrNull(row.currentParent) ?? textOrNull(row.topologyParent),
      archetype: textOrNull(row.archetype),
      harness: textOrNull(row.harness),
      model: textOrNull(row.model),
      effort: textOrNull(row.effort) ?? textOrNull(row.thinkingLevel),
      host: textOrNull(row.host),
      pinnedAccountId: row.account?.pinned === true ? textOrNull(row.account.id) : null,
    });
  }
  return { agents, incompleteCount };
}

async function serveTunerRoster(response, gateway, target) {
  const reply = await gatewayRequest(gateway, '/agent/dispatch', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(target.dispatch)) });
  if (reply.status !== 200) {
    writeGatewayReply(response, reply);
    return;
  }
  let projected;
  try { projected = projectTunerRoster(JSON.parse(reply.body.toString('utf8'))); }
  catch { /* Answered below as unusable Gateway data. */ }
  if (projected) writeJson(response, 200, projected);
  else writeJson(response, 502, { error: { code: 'gateway_unusable', message: 'The Gateway did not return an agent list.' } });
}

// What Tuner's plan-usage view reads. Labels, which are often email addresses, and everything else the
// Gateway sends about an account stay on the server.
const pick = (value, fields) => Object.fromEntries(fields.filter((field) => Object.hasOwn(value, field))
  .map((field) => [field, ['string', 'number', 'boolean'].includes(typeof value[field]) ? value[field] : null]));

function projectPlanUsage(accounts, capacity) {
  if (!Array.isArray(accounts?.accounts) || !Array.isArray(capacity?.results)) return undefined;
  return {
    accounts: { accounts: accounts.accounts.filter(plainObject).map((account) => pick(account, ['id', 'harness', 'host', 'serving'])) },
    capacity: { results: capacity.results.filter(plainObject).map((result) => ({
      ...pick(result, ['accountId']),
      sample: plainObject(result.sample) ? {
        ...pick(result.sample, ['observedAt']),
        windows: Array.isArray(result.sample.windows)
          ? result.sample.windows.filter(plainObject).map((window) => pick(window, ['usedPercent', 'resetsAt', 'model'])) : [],
      } : null,
      error: plainObject(result.error) ? pick(result.error, ['code']) : null,
      summary: plainObject(result.summary) ? pick(result.summary, ['subscriptionStatus']) : null,
    })) },
  };
}

async function servePlanUsage(response, gateway, target) {
  const replies = await Promise.all([gatewayRequest(gateway, target.accountsPath), gatewayRequest(gateway, target.capacityPath)]);
  const [accounts, capacity] = replies.map((reply) => {
    try { return JSON.parse(reply.body.toString('utf8')); } catch { return undefined; }
  });
  // A Gateway without these reads, or with provider accounts turned off, or that keeps them from this user.
  if (replies.some((reply, index) => reply.status === 404 ||
      ['PROVIDER_ACCOUNTS_DISABLED', 'CAPACITY_DISABLED'].includes([accounts, capacity][index]?.error?.code))) {
    writeJson(response, 404, { error: { code: 'plan_usage_unavailable' } });
    return;
  }
  // The Gateway refuses the capacity read when no account has a plan to report on.
  const noPlans = replies[1].status === 409 && capacity?.error?.code === 'NO_ACCOUNTS_ONBOARDED';
  if (replies[0].status !== 200 || (replies[1].status !== 200 && !noPlans)) {
    writeJson(response, 502, { error: { code: 'gateway_refused' } });
    return;
  }
  const projected = projectPlanUsage(accounts, noPlans ? { results: [] } : capacity);
  if (projected) writeJson(response, 200, projected);
  else writeJson(response, 502, { error: { code: 'gateway_unusable' } });
}

export function parseServiceHttpTarget(rawUrl, runtime) {
  try {
    const request = new URL(rawUrl, 'http://chat-service.invalid');
    if (request.origin !== 'http://chat-service.invalid') return undefined;
    const gatewayOrigin = selectedGatewayOrigin(request.searchParams, runtime.gatewayOrigin);
    if (!gatewayOrigin) return undefined;
    const routeParams = [...request.searchParams.entries()].filter(([name]) => name !== 'gateway');
    if (request.pathname === '/__chat/gateway/version' && routeParams.length === 0) {
      return { kind: 'version', gatewayOrigin, path: '/version' };
    }

    const tuner = runtime.principalKey
      ? parseTunerTarget(request.pathname, routeParams, runtime.principalKey) : undefined;
    if (tuner) return { gatewayOrigin, ...tuner };

    const pills = runtime.workItemPillsEnabled === true && runtime.principalKey
      ? parseWorkItemPillsTarget(request.pathname, routeParams, runtime.principalKey) : undefined;
    if (pills) return { kind: 'work-item-pills', gatewayOrigin, ...pills };

    if (runtime.principalKey && request.pathname === '/__chat/api/decision-request-agents' && routeParams.length === 0) {
      return { kind: 'decision-request-agents', gatewayOrigin };
    }

    const directDecision = /^\/__chat\/api\/decision-requests(?:\/([^/]+))?$/.exec(request.pathname);
    if (runtime.principalKey && directDecision && routeParams.length === 0) {
      const decisionId = directDecision[1] && decodeSessionPath(directDecision[1]);
      if (!directDecision[1] || decisionId) return { kind: 'decision-requests', gatewayOrigin, decisionId };
    }

    const decision = /^\/__chat\/api\/sessions\/([^/]+)\/decision-requests(?:\/([^/]+))?$/.exec(request.pathname);
    const decisionSession = decision && decodeSessionPath(decision[1]);
    const decisionId = decision?.[2] && decodeSessionPath(decision[2]);
    if (runtime.principalKey && decisionSession && (!decision[2] || decisionId) && routeParams.length === 0) {
      return { kind: 'decision-requests', gatewayOrigin, sessionKey: decisionSession, decisionId };
    }

    const attest = /^\/__chat\/api\/attests\/([^/]+)$/.exec(request.pathname);
    const attestId = attest && decodeSessionPath(attest[1]);
    if (attestId && routeParams.length === 0) {
      return { kind: 'detail', gatewayOrigin,
        path: `/api/attests/${encodeURIComponent(attestId)}?asUser=${encodeURIComponent(runtime.principalKey)}` };
    }
    if (request.pathname === '/__chat/upload' && routeParams.length === 0) {
      return { kind: 'upload', gatewayOrigin, path: `/upload?asUser=${encodeURIComponent(runtime.principalKey)}` };
    }
    const download = /^\/__chat\/download\/([^/]+)$/.exec(request.pathname);
    const assetId = download && decodeSessionPath(download[1]);
    if (assetId && routeParams.length === 0) {
      return { kind: 'download', gatewayOrigin,
        path: `/download/${encodeURIComponent(assetId)}?asUser=${encodeURIComponent(runtime.principalKey)}` };
    }

    const readMarker = /^\/__chat\/api\/read-markers\/([^/]+)$/.exec(request.pathname);
    const readMarkerScope = readMarker && decodeSessionPath(readMarker[1]);
    if (runtime.operatorPrincipalKey && readMarkerScope && routeParams.length === 0) {
      return {
        kind: 'read-marker',
        gatewayOrigin,
        path: `/api/read-markers/${encodeURIComponent(readMarkerScope)}?asUser=${encodeURIComponent(runtime.operatorPrincipalKey)}`,
      };
    }

    const detail = /^\/__chat\/api\/sessions\/([^/]+)$/.exec(request.pathname);
    const detailSession = detail && decodeSessionPath(detail[1]);
    if (detailSession && routeParams.length === 0) {
      return {
        kind: 'detail',
        gatewayOrigin,
        sessionKey: detailSession,
        path: `/api/sessions/${encodeURIComponent(detailSession)}?asUser=${encodeURIComponent(runtime.principalKey)}`,
      };
    }

    // The session's status as the signed-in person, reduced to what the first-model refusal choice reads.
    const sessionStatus = /^\/__chat\/api\/session-status\/([^/]+)$/.exec(request.pathname);
    const statusSession = sessionStatus && decodeSessionPath(sessionStatus[1]);
    if (statusSession && routeParams.length === 0) {
      const query = new URLSearchParams([['sessionKey', statusSession], ['asUser', runtime.principalKey]]);
      return { kind: 'session-status', gatewayOrigin, sessionKey: statusSession, path: `/api/session-status?${query}` };
    }

    const toolDetail = /^\/__chat\/api\/sessions\/([^/]+)\/tool-calls\/([^/]+)$/.exec(request.pathname);
    const toolSession = toolDetail && decodeSessionPath(toolDetail[1]);
    const toolId = toolDetail && decodeSessionPath(toolDetail[2]);
    if (toolSession && toolId && routeParams.length === 0) {
      return { kind: 'detail', gatewayOrigin, sessionKey: toolSession,
        path: `/api/sessions/${encodeURIComponent(toolSession)}/tool-calls/${encodeURIComponent(toolId)}?asUser=${encodeURIComponent(runtime.principalKey)}` };
    }
    const tools = /^\/__chat\/api\/sessions\/([^/]+)\/tool-calls$/.exec(request.pathname);
    const toolsSession = tools && decodeSessionPath(tools[1]);
    if (toolsSession) {
      const allowed = new Set(['limit', 'before', 'afterMessageSeqFromInclusive', 'afterMessageSeqToExclusive']);
      if (new Set(routeParams.map(([name]) => name)).size !== routeParams.length ||
          routeParams.some(([name]) => !allowed.has(name))) return undefined;
      for (const [name, value] of routeParams) {
        if (name === 'before') { if (!value) return undefined; continue; }
        if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) return undefined;
        if (name === 'limit' && (Number(value) < 1 || Number(value) > 500)) return undefined;
      }
      const query = new URLSearchParams([['asUser', runtime.principalKey], ...routeParams]);
      return { kind: 'transcript', gatewayOrigin, sessionKey: toolsSession,
        path: `/api/sessions/${encodeURIComponent(toolsSession)}/tool-calls?${query}` };
    }

    const turnEvents = /^\/__chat\/api\/sessions\/([^/]+)\/turn-events$/.exec(request.pathname);
    const turnEventsSession = turnEvents && decodeSessionPath(turnEvents[1]);
    if (turnEventsSession) {
      const allowed = new Set(['limit', 'turnSeq', 'before']);
      const names = routeParams.map(([name]) => name);
      if (new Set(names).size !== names.length || names.some((name) => !allowed.has(name)) ||
          !names.includes('limit') || !names.includes('turnSeq')) return undefined;
      for (const [name, value] of routeParams) {
        if (name === 'before') { if (!value) return undefined; continue; }
        if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) return undefined;
        const number = Number(value);
        if (number < 1 || (name === 'limit' && number > 500)) return undefined;
      }
      const query = new URLSearchParams([['asUser', runtime.principalKey], ...routeParams]);
      return { kind: 'transcript', gatewayOrigin, sessionKey: turnEventsSession,
        path: `/api/sessions/${encodeURIComponent(turnEventsSession)}/turn-events?${query}` };
    }

    const trigger = /^\/__chat\/api\/sessions\/([^/]+)\/messages\/([^/]+)$/.exec(request.pathname);
    const triggerSession = trigger && decodeSessionPath(trigger[1]);
    const triggerMessage = trigger && decodeSessionPath(trigger[2]);
    if (triggerSession && triggerMessage && routeParams.length === 0) {
      return {
        kind: 'detail', gatewayOrigin, sessionKey: triggerSession,
        path: `/api/sessions/${encodeURIComponent(triggerSession)}/messages/${encodeURIComponent(triggerMessage)}?asUser=${encodeURIComponent(runtime.principalKey)}`,
      };
    }

    const sessionTurns = /^\/__chat\/api\/sessions\/([^/]+)\/turns$/.exec(request.pathname);
    const turnsSession = sessionTurns && decodeSessionPath(sessionTurns[1]);
    if (turnsSession && routeParams.length === 2 &&
        request.searchParams.get('limit') === '50' &&
        (request.searchParams.get('tail') === 'true' || request.searchParams.get('before'))) {
      return {
        kind: 'transcript', gatewayOrigin, sessionKey: turnsSession,
        path: `/api/sessions/${encodeURIComponent(turnsSession)}/turns?asUser=${encodeURIComponent(runtime.principalKey)}&limit=50&` +
          (request.searchParams.has('before') ? `before=${encodeURIComponent(request.searchParams.get('before'))}` : 'tail=true'),
      };
    }

    const turn = /^\/__chat\/api\/turns\/([1-9][0-9]*)$/.exec(request.pathname);
    if (turn && Number.isSafeInteger(Number(turn[1]))) {
      const sessionKey = request.searchParams.get('sessionKey');
      if (routeParams.length === 0 || (routeParams.length === 1 &&
          routeParams[0][0] === 'sessionKey' && sessionKey?.trim())) {
        return {
          kind: 'detail', gatewayOrigin,
          ...(sessionKey === null ? {} : { sessionKey }),
          path: `/api/turns/${turn[1]}?asUser=${encodeURIComponent(runtime.principalKey)}` +
            (sessionKey === null ? '' : `&sessionKey=${encodeURIComponent(sessionKey)}`),
        };
      }
    }

    // Existing Tightbeam users, read as the configured principal. Chat never makes users.
    const configuredUser = runtime.configuredPrincipalKey ?? runtime.principalKey;
    if (request.pathname === '/__chat/api/users' && routeParams.length === 0) {
      return { kind: 'detail', gatewayOrigin, path: `/api/users?asUser=${encodeURIComponent(configuredUser)}` };
    }
    const user = /^\/__chat\/api\/users\/([^/]+)$/.exec(request.pathname);
    const userId = user && decodeSessionPath(user[1]);
    if (userId && routeParams.length === 0) {
      return { kind: 'detail', gatewayOrigin,
        path: `/api/users/${encodeURIComponent(userId)}?asUser=${encodeURIComponent(configuredUser)}` };
    }

    const role = /^\/__chat\/api\/roles\/([^/]+)$/.exec(request.pathname);
    const roleName = role && decodeSessionPath(role[1]);
    if (roleName && routeParams.length === 0) {
      return {
        kind: 'detail', gatewayOrigin,
        path: `/api/roles/${encodeURIComponent(roleName)}?asUser=${encodeURIComponent(runtime.principalKey)}`,
      };
    }

    const recordEvents = /^\/__chat\/api\/sessions\/([^/]+)\/record-events$/.exec(request.pathname);
    if (recordEvents) {
      const selected = decodeSessionPath(recordEvents[1]);
      if (!selected || request.searchParams.get('limit') !== '50' ||
          routeParams.some(([name]) => !['limit', 'before'].includes(name)) ||
          new Set(routeParams.map(([name]) => name)).size !== routeParams.length) return undefined;
      const query = new URLSearchParams({ asUser: runtime.principalKey, limit: '50' });
      const before = request.searchParams.get('before');
      if (before) query.set('before', before);
      return { kind: 'detail', gatewayOrigin,
        path: `/api/sessions/${encodeURIComponent(selected)}/record-events?${query}` };
    }

    const filedWorkItems = /^\/__chat\/api\/sessions\/([^/]+)\/filed-work-items$/.exec(request.pathname);
    if (filedWorkItems) {
      const selected = decodeSessionPath(filedWorkItems[1]);
      const ids = request.searchParams.getAll('ids');
      if (ids.length) {
        if (!selected || ids.length > 50 || routeParams.some(([name]) => name !== 'ids') ||
            ids.some(id => !/^wi_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))) return undefined;
        const query = new URLSearchParams({ asUser: runtime.principalKey, createdBySession: selected });
        for (const id of new Set(ids)) query.append('ids', id);
        return { kind: 'filed-work-items', gatewayOrigin, path: `/api/work-items?${query}` };
      }
      const limit = request.searchParams.get('limit') ?? '';
      const before = request.searchParams.get('before');
      if (!selected || !/^[1-9][0-9]?$/.test(limit) || Number(limit) > 50 || before === '' ||
          routeParams.some(([name]) => !['limit', 'before'].includes(name)) ||
          new Set(routeParams.map(([name]) => name)).size !== routeParams.length) return undefined;
      const query = new URLSearchParams({ asUser: runtime.principalKey, createdBySession: selected, limit });
      if (before) query.set('before', before);
      else query.set('tail', 'true');
      return { kind: 'filed-work-items', gatewayOrigin, path: `/api/work-items?${query}` };
    }

    const messages = /^\/__chat\/api\/sessions\/([^/]+)\/messages$/.exec(request.pathname);
    const messageSession = messages && decodeSessionPath(messages[1]);
    if (!messageSession) return undefined;

    if (routeParams.length !== 2 || request.searchParams.get('limit') !== '50') return undefined;
    const before = request.searchParams.get('before');
    const after = request.searchParams.get('after');
    const upstreamQuery = new URLSearchParams([['asUser', runtime.principalKey], ['limit', '50']]);
    if (request.searchParams.get('tail') === 'true') upstreamQuery.set('tail', 'true');
    else if (before) upstreamQuery.set('before', before);
    else if (after) upstreamQuery.set('after', after);
    else return undefined;
    return {
      kind: 'transcript', gatewayOrigin,
      path: `/api/sessions/${encodeURIComponent(messageSession)}/messages?${upstreamQuery}`,
    };
  } catch {
    return undefined;
  }
}

export function parseServiceWebSocketTarget(rawUrl, runtime) {
  try {
    const request = new URL(rawUrl, 'http://chat-service.invalid');
    if (request.origin !== 'http://chat-service.invalid') return undefined;
    const gatewayOrigin = selectedGatewayOrigin(request.searchParams, runtime.gatewayOrigin);
    if (!gatewayOrigin) return undefined;
    if (request.pathname === '/__chat/ws/decision-changes') {
      const names = [...request.searchParams.keys()];
      if (!runtime.principalKey || names.some(name => name !== 'gateway' && name !== 'protocolVersion') ||
          request.searchParams.getAll('protocolVersion').join() !== '2') return undefined;
      return { path: '/ws/changes?protocolVersion=2', kind: 'decision-changes', gatewayOrigin };
    }
    if (request.pathname === '/__chat/ws/work-changes') {
      const names = [...request.searchParams.keys()];
      if (runtime.workItemPillsEnabled !== true || !runtime.principalKey ||
          names.some((name) => name !== 'gateway' && name !== 'protocolVersion') ||
          request.searchParams.getAll('protocolVersion').join() !== '2') return undefined;
      // No selected session: the browser subscribes to each work item it shows.
      return { path: '/ws/changes?protocolVersion=2', kind: 'work-changes', gatewayOrigin };
    }
    if (request.pathname === '/__chat/api/tuner/changes') {
      const names = [...request.searchParams.keys()];
      if (!runtime.principalKey ||
          names.some((name) => name !== 'gateway' && name !== 'protocolVersion') ||
          request.searchParams.getAll('protocolVersion').join() !== '2') return undefined;
      // No selected session: the browser subscribes to the change classes Tuner follows.
      return { path: '/ws/changes?protocolVersion=2', kind: 'tuner-changes', gatewayOrigin };
    }
    const sessionKeys = request.searchParams.getAll('sessionKey');
    if (sessionKeys.length !== 1 || !sessionKeys[0]?.trim()) return undefined;
    if ([...request.searchParams.keys()].some((key) => !['gateway', 'sessionKey', 'protocolVersion'].includes(key))) {
      return undefined;
    }

    if (request.pathname === '/__chat/ws/changes') {
      if (request.searchParams.getAll('protocolVersion').length !== 1 ||
          request.searchParams.get('protocolVersion') !== '2') {
        return undefined;
      }
      return { path: '/ws/changes?protocolVersion=2', kind: 'changes', gatewayOrigin, sessionKey: sessionKeys[0] };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// A Gateway that refuses a large body and resets the connection while it is still being written makes the socket emit
// an error after its request has finished; with no listener that is an unhandled 'error' event and ends the whole process.
// Keep-alive reuses sockets, so each socket gets exactly one listener, however many requests it carries.
const guardedSockets = new WeakSet();
function guardSocketErrors(socket) {
  if (!socket || guardedSockets.has(socket)) return;
  guardedSockets.add(socket);
  socket.on('error', () => {});
}
function gatewayHttpRequest(base, ...args) {
  const protocol = base.startsWith('https:') ? https : http;
  const request = protocol.request(base, ...args);
  request.on('socket', guardSocketErrors);
  return request;
}

function gatewayCliVersionFromReply(reply) {
  if (reply.status !== 200) throw new Error('Gateway version is unavailable.');
  let version;
  try { version = JSON.parse(reply.body.toString('utf8')).version; }
  catch { throw new Error('Gateway version is unavailable.'); }
  if (typeof version !== 'string' || !version.trim()) {
    throw new Error('Gateway version is unavailable.');
  }
  return version;
}

function gatewayCliVersion(gateway) {
  if (typeof gateway.cliVersion === 'string' && gateway.cliVersion.trim()) {
    return Promise.resolve(gateway.cliVersion);
  }
  if (!gateway.cliVersionPromise) {
    const pending = gatewayRequest(gateway, '/version', { authorize: false })
      .then(gatewayCliVersionFromReply)
      .then((version) => {
        gateway.cliVersion = version;
        return version;
      })
      .finally(() => {
        if (gateway.cliVersionPromise === pending) gateway.cliVersionPromise = undefined;
      });
    gateway.cliVersionPromise = pending;
  }
  return gateway.cliVersionPromise;
}

function isIncompatibleCliReply(reply) {
  if (reply.status !== 426) return false;
  try { return JSON.parse(reply.body.toString('utf8')).error?.code === 'incompatible_cli'; }
  catch { return false; }
}

async function gatewayRequest(
  gateway,
  path,
  { method = 'GET', headers = {}, body, authorize = true } = {},
  retriedAfterVersionRefresh = false,
) {
  const cliVersion = authorize ? await gatewayCliVersion(gateway) : undefined;
  const reply = await new Promise((resolve, reject) => {
    // Set once the Gateway's reply head is in; returns true when it settled the request with the 413 refusal.
    let settleEarlyRefusal = () => false;
    const request = gatewayHttpRequest(gateway.base, {
      method,
      path,
      headers: {
        ...(authorize ? { authorization: `Bearer ${gateway.token}` } : {}),
        accept: 'application/json',
        ...headers,
        ...(authorize ? { 'x-tightbeam-cli-version': cliVersion } : {}),
      },
    }, (reply) => {
      const chunks = [];
      // A gateway may refuse a large body early (HTTP 413) and then close or reset the connection before the
      // body is fully written. When that 413 head has arrived it is the answer, whatever happens to the socket after.
      let settled = false;
      const settleRefusal = () => {
        if (settled || reply.statusCode !== 413) return false;
        settled = true;
        let partial = Buffer.concat(chunks);
        try { JSON.parse(partial.toString('utf8')); }
        catch { partial = Buffer.from(JSON.stringify({ error: { code: 'invalid_message', message: 'request body too large' } })); }
        resolve({ status: 413, contentType: reply.headers['content-type'] ?? 'application/json; charset=utf-8', body: partial });
        return true;
      };
      settleEarlyRefusal = settleRefusal;
      reply.on('error', (error) => { if (!settleRefusal() && !settled) { settled = true; reject(error); } });
      reply.on('close', () => { if (!reply.complete && !settleRefusal() && !settled) { settled = true; reject(new Error('Gateway response was cut off')); } });
      reply.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      reply.on('end', () => {
        if (settled) return;
        settled = true;
        const result = {
          status: reply.statusCode ?? 502,
          contentType: reply.headers['content-type'] ?? 'application/json; charset=utf-8',
          body: Buffer.concat(chunks),
        };
        if (path === '/version' && result.status === 200) {
          try { gateway.cliVersion = gatewayCliVersionFromReply(result); }
          catch { /* The next authenticated request will retry the version lookup. */ }
        }
        resolve(result);
      });
    });
    request.setTimeout(15000, () => request.destroy(new Error('Gateway request timed out')));
    // The request error can arrive before or after the reply head: a 413 that already arrived wins.
    request.on('error', (error) => { if (!settleEarlyRefusal()) reject(error); });
    request.end(body);
  });

  // Callers fix the dispatched verb: serviceAgentDispatch's post, read-marker-set or assess_attachments, or one pill read.
  // An incompatible_cli refusal means the Gateway acted on nothing, so the one resend after a version
  // refresh is safe for every dispatched verb, the model choice's tune included.
  if (!retriedAfterVersionRefresh && authorize && path === '/agent/dispatch' &&
      isIncompatibleCliReply(reply)) {
    if (gateway.cliVersion === cliVersion) gateway.cliVersion = undefined;
    let refreshedVersion;
    try { refreshedVersion = await gatewayCliVersion(gateway); }
    catch { return reply; }
    if (refreshedVersion !== cliVersion) {
      return gatewayRequest(gateway, path, { method, headers, body, authorize }, true);
    }
  }

  return reply;
}

function writeGatewayReply(response, reply) {
  response.writeHead(reply.status, {
    'content-type': reply.contentType,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': reply.body.length,
  });
  response.end(reply.body);
}

// Gateway rows are large; the browser needs only these fields.
function filedWorkItemsReply(reply, principalKey) {
  if (reply.status !== 200) return reply;
  const value = JSON.parse(reply.body.toString('utf8'));
  const items = value.items.map((item) => pillWorkItem(item, principalKey)).filter(Boolean);
  return { ...reply, body: Buffer.from(JSON.stringify({ items,
    oldestCursor: value.page?.oldestCursor ?? null, hasOlder: value.page?.hasMoreBefore === true,
    ...(value.page?.partial === true ? { partial: true } : {}) })) };
}

// Recompute from the same durable requests, graph and filing evidence Chat reads.
async function serveTunerDecisionPills(response, gateway, runtime) {
  if (runtime.workItemPillsEnabled !== true) return writeJson(response, 200, { items: [] });
  const principal = runtime.principalKey;
  async function read(path, options) {
    const reply = await gatewayRequest(gateway, path, options);
    if (reply.status === 404) return undefined;
    if (reply.status !== 200) throw new Error('Decision pill source unavailable.');
    return JSON.parse(reply.body.toString('utf8'));
  }
  const dispatch = async (verb, params) => (await read('/agent/dispatch', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ verb, asUser: principal, params })),
  }))?.result;
  const [requests, inspected] = await Promise.all([
    dispatch('decision-requests', { status: 'all' }), dispatch('inspect', {}),
  ]);
  if (!Array.isArray(requests?.decisionRequests) || !Array.isArray(inspected?.sessions))
    return writeJson(response, 502, { error: { code: 'gateway_unusable' } });
  const graph = new Map(inspected.sessions.map(row => [row.sessionKey, row]));
  const details = new Map();
  const assignments = new Map();
  const filings = new Map();
  const query = new URLSearchParams({ asUser: principal });
  const agent = key => {
    if (graph.has(key)) return Promise.resolve(graph.get(key));
    if (!details.has(key)) details.set(key, read(`/api/sessions/${encodeURIComponent(key)}?${query}`).then(body => ({ spawnedBy: body?.item?.spawnedBy })));
    return details.get(key);
  };
  // Gateway list rows are summaries: older supported versions omit the original
  // raiserSessionKey there. Chat reads each visible candidate's detail before scope.
  const candidates = requests.decisionRequests.filter(row => isUserDecision(row, principal) && isOpenDecisionPill(row));
  const rows = (await Promise.all(candidates.map(async candidate => {
    const detail = await dispatch('decision-request', { requestId: candidate.id });
    const row = detail?.decisionRequest;
    return row?.id === candidate.id && isUserDecision(row, principal) && isOpenDecisionPill(row) ? row : undefined;
  }))).filter(Boolean);
  // Resolve each distinct assignment and work item once, independently of roster size.
  async function workItem(row) {
    let id = row.workItemId ?? row.context?.workItemId;
    if (!id && row.assignmentId) {
      if (!assignments.has(row.assignmentId)) assignments.set(row.assignmentId,
        read(`/api/assignments/${encodeURIComponent(row.assignmentId)}?${query}`).then(body => body?.item?.workItemId));
      id = await assignments.get(row.assignmentId);
    }
    if (!id) return undefined;
    if (!filings.has(id)) filings.set(id, read(`/api/work-items/${encodeURIComponent(id)}?${query}`)
      .then(body => pillWorkItem(body?.item, principal)?.id === id ? body.item : undefined));
    return filings.get(id);
  }
  const visible = new Set();
  await Promise.all(rows.map(async row => {
    const [ancestors, work] = await Promise.all([
      (async () => {
        const keys = [];
        for await (const key of decisionAgentAncestors(decisionRaiser(row), agent)) keys.push(key);
        return keys;
      })(),
      workItem(row),
    ]);
    for (const key of ancestors) visible.add(key);
    // Chat's filed-work read filters this same durable createdBySession field.
    if (textOrNull(work?.createdBySession)) visible.add(work.createdBySession);
  }));
  const items = inspected.sessions.filter(session => session.state === 'active' && visible.has(session.sessionKey))
    .map(session => ({ sessionKey: session.sessionKey, color: decisionPillColor }));
  return writeJson(response, 200, { items });
}

// Operator requests use the dispatch reads. The public state collection omits them,
// and decision_request.changed notices can carry just the request ID.
async function serveDecisionRequests(request, response, gateway, target, principalKey) {
  const dispatch = (verb, params) => gatewayRequest(gateway, '/agent/dispatch', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ verb, asUser: principalKey, params })),
  });
  const inConversation = row => isUserDecision(row, principalKey, target.sessionKey);
  if (!target.decisionId) {
    const reply = await dispatch('decision-requests', { status: target.sessionKey ? 'open' : 'all' });
    if (reply.status !== 200) return writeGatewayReply(response, reply);
    const rows = JSON.parse(reply.body.toString('utf8')).result?.decisionRequests;
    if (!Array.isArray(rows)) return writeJson(response, 502, { error: { code: 'gateway_unusable' } });
    return writeJson(response, 200, { items: rows.filter(inConversation).map(({ id }) => ({ id })) });
  }

  const requestId = target.decisionId;
  const detail = await dispatch('decision-request', { requestId });
  if (detail.status !== 200) return writeGatewayReply(response, detail);
  const row = JSON.parse(detail.body.toString('utf8')).result?.decisionRequest;
  if (row?.id !== requestId || !inConversation(row)) {
    return writeJson(response, 404, { error: { code: 'not_found' } });
  }
  if (request.method === 'GET') {
    // Lifecycle notices can link an assignment's work item even when the decision
    // record carries only assignmentId. Resolve that same durable link on reload.
    if (row.assignmentId && !row.workItemId && !row.context?.workItemId) {
      const assignment = await gatewayRequest(gateway,
        `/api/assignments/${encodeURIComponent(row.assignmentId)}?asUser=${encodeURIComponent(principalKey)}`);
      if (assignment.status === 200) {
        const item = JSON.parse(assignment.body.toString('utf8')).item;
        const workItemId = textOrNull(item?.workItemId);
        if (workItemId) return writeJson(response, 200, { item: { ...row, workItemId } });
      } else if (assignment.status !== 404) return writeGatewayReply(response, assignment);
    }
    return writeJson(response, 200, { item: row });
  }
  if (row.status !== 'open') return writeJson(response, 409, { error: { code: 'not_open' } });

  let input;
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return writeJson(response, 400, { error: { code: 'invalid_request' } });
  }
  if (!nonEmptyText(input?.value) || !['choice', 'text'].includes(input?.mode)) {
    return writeJson(response, 400, { error: { code: 'invalid_request' } });
  }

  const value = input.value;
  const reply = row.kind === 'agent' ? await dispatch('answer', { requestId, answer: value })
    : row.kind === 'operator' ? await dispatch('operator-rule', {
      requestId, ...(input.mode === 'choice' ? { decision: value } : { response: value }),
    })
      : await dispatch('rule', { requestId, decision: value });
  return writeGatewayReply(response, reply);
}

async function serviceHttp(request, response, runtime) {
  if (request.method === 'POST' && (request.url?.startsWith('/__chat/agent/dispatch') || request.url?.startsWith('/__chat/api/session-control'))) {
    await serviceAgentDispatch(request, response, runtime);
    return;
  }
  if (!serviceReady(runtime)) {
    writeJson(response, 503, { error: { code: 'chat_service_unconfigured' } });
    return;
  }
  const target = parseServiceHttpTarget(request.url ?? '', runtime);
  if (!target) {
    writeJson(response, 404, { error: { code: 'not_found' } });
    return;
  }
  const method = target.kind === 'upload' ? 'POST' : 'GET';
  const decisionWrite = target.kind === 'decision-requests' && target.decisionId && request.method === 'POST';
  if (request.method !== method && !decisionWrite) {
    response.writeHead(405, { allow: target.kind === 'decision-requests' && target.decisionId ? 'GET, POST' : method, 'cache-control': 'no-store' }).end();
    return;
  }
  const gateway = runtime.gateways.get(target.gatewayOrigin);
  if (!gateway?.available) {
    writeJson(response, 503, { error: { code: 'chat_gateway_unavailable' } });
    return;
  }

  if (target.kind === 'upload' || target.kind === 'download') {
    // Forward original multipart bytes and streamed downloads under the existing
    // service identity. The Gateway owns file/type/body limits and their errors.
    const remote = gatewayHttpRequest(gateway.base, { method, path: target.path,
      headers: { authorization: `Bearer ${gateway.token}`,
        ...(request.headers['content-type'] ? { 'content-type': request.headers['content-type'] } : {}),
        ...(request.headers['content-length'] ? { 'content-length': request.headers['content-length'] } : {}) },
    }, reply => {
      response.writeHead(reply.statusCode ?? 502, {
        'content-type': reply.headers['content-type'] ?? 'application/octet-stream',
        'cache-control': 'no-store',
        ...(reply.headers['content-length'] ? { 'content-length': reply.headers['content-length'] } : {}),
      });
      reply.on('error', () => response.destroy());
      reply.pipe(response);
    });
    remote.on('error', () => {
      if (!response.headersSent) writeJson(response, 502, { error: { code: 'gateway_unavailable' } });
      else response.destroy();
    });
    request.on('aborted', () => remote.destroy());
    response.on('close', () => remote.destroy());
    request.pipe(remote);
    return;
  }
  try {
    if (target.kind === 'decision-request-agents') {
      const reply = await gatewayRequest(gateway, '/agent/dispatch', { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ verb: 'inspect', asUser: runtime.principalKey, params: {} })) });
      if (reply.status !== 200) return writeGatewayReply(response, reply);
      const sessions = JSON.parse(reply.body.toString('utf8')).result?.sessions;
      if (!Array.isArray(sessions)) return writeJson(response, 502, { error: { code: 'gateway_unusable' } });
      return writeJson(response, 200, { items: sessions.filter(row => textOrNull(row.sessionKey)).map(row => ({
        sessionKey: row.sessionKey, displayName: textOrNull(row.displayName), spawnedBy: textOrNull(row.spawnedBy),
        ...(Object.hasOwn(row, 'currentParent') ? { currentParent: textOrNull(row.currentParent) } : {}),
      })) });
    }
    if (target.kind === 'decision-requests') {
      await serveDecisionRequests(request, response, gateway, target, runtime.principalKey);
      return;
    }
    if (target.kind === 'tuner-decision-pills') {
      await serveTunerDecisionPills(response, gateway, runtime);
      return;
    }
    if (target.kind === 'tuner-roster') {
      await serveTunerRoster(response, gateway, target);
      return;
    }
    if (target.kind === 'tuner-plan-usage') {
      await servePlanUsage(response, gateway, target);
      return;
    }
    if (target.kind === 'work-item-pills') {
      await serveWorkItemPills(response, gateway, target, runtime.principalKey);
      return;
    }
    if (target.kind === 'filed-work-items') {
      writeGatewayReply(response, filedWorkItemsReply(await gatewayRequest(gateway, target.path), runtime.principalKey));
      return;
    }
    if (target.kind === 'session-status') {
      const reply = await gatewayRequest(gateway, target.path);
      if (reply.status !== 200) {
        writeGatewayReply(response, reply);
        return;
      }
      let projected;
      try { projected = projectSessionStatus(JSON.parse(reply.body.toString('utf8'))); }
      catch { /* Answered below as unusable Gateway data. */ }
      if (projected) writeJson(response, 200, projected);
      else writeJson(response, 502, { error: { code: 'gateway_unusable' } });
      return;
    }
    if (target.kind === 'version' || target.kind === 'detail' || target.kind === 'transcript' || target.kind === 'read-marker') {
      writeGatewayReply(response, await gatewayRequest(gateway, target.path, {
        authorize: target.kind !== 'version',
      }));
      return;
    }
  } catch {
    writeJson(response, 502, { error: { code: 'gateway_unavailable' } });
  }
}

function parseServiceAgentDispatchTarget(rawUrl, runtime) {
  try {
    const request = new URL(rawUrl, 'http://chat-service.invalid');
    if (request.origin !== 'http://chat-service.invalid' || !['/__chat/agent/dispatch', '/__chat/api/session-control'].includes(request.pathname) ||
        [...request.searchParams.keys()].some((name) => name !== 'gateway')) return undefined;
    const gatewayOrigin = selectedGatewayOrigin(request.searchParams, runtime.gatewayOrigin);
    if (!gatewayOrigin) return undefined;
    if (!runtime.gateways.has(gatewayOrigin)) return undefined;
    return { gatewayOrigin, path: request.pathname === '/__chat/api/session-control' ? '/api/session-control' : '/agent/dispatch' };
  } catch {
    return undefined;
  }
}

const plainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const nonEmptyText = (value) => typeof value === 'string' && value.trim() !== '';

/**
 * The Gateway's session status reduced to what the first-model refusal choice reads. Role choices
 * keep their order and literal strings; the array is omitted when the Gateway sent none.
 */
export function projectSessionStatus(value) {
  if (!plainObject(value)) return undefined;
  const display = plainObject(value.display) ? value.display : {};
  const text = (field) => nonEmptyText(value[field]) ? value[field] : nonEmptyText(display[field]) ? display[field] : null;
  const roleModelChoices = Array.isArray(value.roleModelChoices)
    ? value.roleModelChoices.flatMap((entry) => {
      if (!plainObject(entry) || !nonEmptyText(entry.model)) return [];
      const declared = ['harness', 'context', 'effort'].filter((field) => typeof entry[field] === 'string' && entry[field] !== '');
      return [{ model: entry.model, ...Object.fromEntries(declared.map((field) => [field, entry[field]])) }];
    })
    : undefined;
  return {
    ...(plainObject(value.capabilities) && plainObject(value.capabilities.steerCurrentRun)
      ? { capabilities: { steerCurrentRun: { supported: value.capabilities.steerCurrentRun.supported === true,
        attachmentsSupported: value.capabilities.steerCurrentRun.attachmentsSupported === true } } } : {}),
    ...(plainObject(value.run) ? { run: { turnSeq: Number.isSafeInteger(value.run.turnSeq) ? value.run.turnSeq : null } } : {}),
    lastTurnError: typeof value.lastTurnError === 'string' ? value.lastTurnError : null,
    harness: text('harness'),
    model: text('model'),
    ...(roleModelChoices ? { roleModelChoices } : {}),
  };
}

const MODEL_CHOICE_FIELDS = Object.freeze({
  set_model: ['action', 'model', 'context', 'effort'],
  set_harness: ['action', 'harness', 'model', 'context', 'effort'],
});

/**
 * The browser's one explicit model choice as the Gateway `tune` dispatch, made as the person on the
 * page's session, exactly as `post` targets it. Answers `{ error }` for any other shape.
 */
export function modelChoiceDispatch(value, asUser) {
  if (Object.keys(value).some((key) => !['verb', 'sessionKey', 'params'].includes(key))) {
    return { error: 'unexpected_field' };
  }
  if (!nonEmptyText(value.sessionKey)) return { error: 'invalid_session' };
  const params = value.params;
  if (!plainObject(params)) return { error: 'invalid_request' };
  const allowed = typeof params.action === 'string' && Object.hasOwn(MODEL_CHOICE_FIELDS, params.action)
    ? MODEL_CHOICE_FIELDS[params.action] : undefined;
  if (!allowed) return { error: 'unsupported_action' };
  if (Object.keys(params).some((key) => !allowed.includes(key))) return { error: 'unexpected_field' };
  if (!nonEmptyText(params.model)) return { error: 'invalid_model' };
  if (params.action === 'set_harness' && !nonEmptyText(params.harness)) return { error: 'invalid_harness' };
  for (const field of ['context', 'effort']) {
    if (field in params && !nonEmptyText(params[field])) return { error: `invalid_${field}` };
  }
  return {
    dispatch: {
      verb: 'tune',
      asUser,
      sessionKey: value.sessionKey,
      params: {
        setting: params.action,
        model: params.model,
        ...('context' in params ? { context: params.context } : {}),
        ...('effort' in params ? { effort: params.effort } : {}),
        ...(params.action === 'set_harness' ? { harness: params.harness } : {}),
      },
    },
  };
}

/**
 * A Gateway answer to the model choice, reduced to `{ ok, code?, message? }`. It is ok only when the
 * Gateway confirms a committed change, at the top level or inside the dispatch envelope's `result`.
 */
export function modelChoiceReply(status, bodyText) {
  let body;
  try { body = JSON.parse(bodyText); } catch { body = undefined; }
  const top = plainObject(body) ? body : {};
  const nested = plainObject(top.result) && 'ok' in top.result ? top.result : undefined;
  const source = nested ?? top;
  if (status >= 200 && status < 300 && source.ok === true) {
    if (!['now', 'next_turn'].includes(source.applies) || source.projectionCommitted !== true) {
      return { ok: false, pending: true, code: 'tune_pending',
        message: 'Model change is awaiting confirmation. Your message has not been sent.' };
    }
    return { ok: true };
  }
  const error = plainObject(source.error) ? source.error : plainObject(top.error) ? top.error : source;
  const code = nonEmptyText(error.code) ? error.code : `http-${status}`;
  const message = nonEmptyText(error.message) ? error.message : undefined;
  if (source.ok !== false && !nonEmptyText(error.code)) {
    return { ok: false, unconfirmed: true, code,
      message: 'Model change could not be confirmed. Your message has not been sent.' };
  }
  return { ok: false, code, ...(message ? { message } : {}) };
}

async function serviceModelChoice(response, gateway, path, value, runtime) {
  const choice = modelChoiceDispatch(value, runtime.principalKey);
  if (choice.error) {
    writeJson(response, 400, { error: { code: choice.error } });
    return;
  }
  const body = Buffer.from(JSON.stringify(choice.dispatch));
  let reply;
  try {
    reply = await gatewayRequest(gateway, path, { method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(body.length) }, body });
  } catch {
    writeJson(response, 502, { ok: false, unconfirmed: true, code: 'gateway_unavailable',
      message: 'Model change could not be confirmed. Your message has not been sent.' });
    return;
  }
  const result = modelChoiceReply(reply.status, reply.body.toString('utf8'));
  writeJson(response, result.pending ? 202 : result.ok ? 200 : reply.status >= 400 ? reply.status : 502, result);
}

async function serviceAgentDispatch(request, response, runtime) {
  if (!serviceReady(runtime)) {
    writeJson(response, 503, { error: { code: 'chat_service_unconfigured' } });
    return;
  }
  const target = parseServiceAgentDispatchTarget(request.url ?? '', runtime);
  if (!target) {
    writeJson(response, 404, { error: { code: 'not_found' } });
    return;
  }
  const gateway = runtime.gateways.get(target.gatewayOrigin);
  if (!gateway?.available) {
    writeJson(response, 503, { error: { code: 'chat_gateway_unavailable' } });
    return;
  }

  const chunks = [];
  try {
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
  } catch {
    writeJson(response, 400, { error: { code: 'invalid_request' } });
    return;
  }
  const body = Buffer.concat(chunks);
  let value;
  try { value = JSON.parse(body.toString('utf8')); }
  catch {
    writeJson(response, 400, { error: { code: 'invalid_request' } });
    return;
  }
  const steering = target.path === '/api/session-control';
  if (!plainObject(value) || (steering ? value.action !== 'steer_current_run' : !['post', 'read-marker-set', 'assess_attachments', 'set_model_choice', 'cancel'].includes(value.verb))) {
    writeJson(response, 404, { error: { code: 'not_found' } });
    return;
  }
  if (value.verb === 'set_model_choice') {
    await serviceModelChoice(response, gateway, target.path, value, runtime);
    return;
  }
  const forwardedBody = Buffer.from(JSON.stringify({ ...value, asUser: runtime.principalKey }));

  try {
    writeGatewayReply(response, await gatewayRequest(gateway, target.path, {
      method: 'POST',
      headers: {
        'content-type': request.headers['content-type'] ?? 'application/json',
        'content-length': String(forwardedBody.length),
      },
      body: forwardedBody,
    }));
  } catch {
    writeJson(response, 502, { error: { code: 'gateway_unavailable' } });
  }
}

function websocketClientTextFrame(value) {
  const payload = Buffer.from(JSON.stringify(value));
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.alloc(payload.length);
  for (let index = 0; index < payload.length; index += 1) masked[index] = payload[index] ^ mask[index % 4];
  return Buffer.concat([header, mask, masked]);
}

function websocketClientPingFrame() {
  const mask = crypto.randomBytes(4);
  return Buffer.from([0x89, 0x80, ...mask]);
}

export function startChangesFeedKeepalive(target, remote) {
  if (target.kind !== 'changes' && target.kind !== 'work-changes' && target.kind !== 'tuner-changes' && target.kind !== 'decision-changes') return () => {};

  const keepalive = setInterval(() => {
    if (!remote.destroyed && remote.writable) remote.write(websocketClientPingFrame());
  }, CHANGE_FEED_KEEPALIVE_INTERVAL_MS);
  keepalive.unref?.();
  return () => clearInterval(keepalive);
}

function proxyServiceWebSocket(request, socket, head, target, runtime, gateway) {
  const headers = {
    host: new URL(gateway.base).host,
    connection: 'Upgrade',
    upgrade: 'websocket',
    'sec-websocket-key': String(request.headers['sec-websocket-key'] ?? ''),
    'sec-websocket-version': String(request.headers['sec-websocket-version'] ?? ''),
  };
  if (typeof request.headers.origin === 'string') headers.origin = request.headers.origin;
  if (request.headers['sec-websocket-protocol']) {
    headers['sec-websocket-protocol'] = request.headers['sec-websocket-protocol'];
  }

  const upstream = gatewayHttpRequest(gateway.base, { method: 'GET', path: target.path, headers });
  upstream.on('upgrade', (reply, remote, remoteHead) => {
    const stopKeepalive = startChangesFeedKeepalive(target, remote);
    const statusText = reply.statusMessage || 'Switching Protocols';
    const headerLines = [];
    for (const [name, value] of Object.entries(reply.headers)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined) headerLines.push(`${name}: ${item}`);
      }
    }
    socket.write(`HTTP/1.1 ${reply.statusCode} ${statusText}\r\n${headerLines.join('\r\n')}\r\n\r\n`);
    if (remoteHead.length) socket.write(remoteHead);
    const auth = {
      type: 'auth',
      token: gateway.token,
      asUser: runtime.principalKey,
      ...(target.sessionKey === undefined ? {} : { sessionKey: target.sessionKey }),
    };
    remote.write(websocketClientTextFrame(auth));
    if (head.length) remote.write(head);
    socket.pipe(remote).pipe(socket);
    socket.on('error', () => { stopKeepalive(); remote.destroy(); });
    remote.on('error', () => { stopKeepalive(); socket.destroy(); });
    socket.on('close', () => { stopKeepalive(); remote.destroy(); });
    remote.on('close', () => { stopKeepalive(); socket.destroy(); });
  });
  upstream.on('response', (reply) => {
    socket.end(`HTTP/1.1 ${reply.statusCode ?? 502} Gateway Refused\r\nConnection: close\r\n\r\n`);
    upstream.destroy();
  });
  upstream.on('error', () => socket.destroy());
  socket.on('close', () => upstream.destroy());
  upstream.end();
}

function parseBridgeTarget(rawUrl) {
  try {
    const request = new URL(rawUrl, 'http://chat-bridge.invalid');
    if (request.origin !== 'http://chat-bridge.invalid') return undefined;
    const match = /^\/gateway\/([^/]+)(\/.*)$/.exec(request.pathname);
    if (!match) return undefined;

    const gateway = canonicalOrigin(decodeURIComponent(match[1]));
    if (!gateway) return undefined;
    const forwarded = new URL(`${match[2]}${request.search}`, gateway);
    if (forwarded.origin !== gateway || forwarded.username || forwarded.password || forwarded.hash) return undefined;

    const pathname = forwarded.pathname;
    const websocket = pathname === '/ws/changes';
    const rest = pathname === '/version' || pathname === '/api/sessions' ||
      /^\/api\/sessions\/[^/]+(?:\/messages)?$/.test(pathname);
    if (!websocket && !rest) return undefined;
    return { gateway, path: `${pathname}${forwarded.search}`, websocket };
  } catch {
    return undefined;
  }
}

function writeJson(response, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length,
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}

function sameBrowserOrigin(origin, expected) {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.origin === expected && parsed.username === '' && parsed.password === '' &&
      parsed.pathname === '/' && parsed.search === '' && parsed.hash === '';
  } catch {
    return false;
  }
}

function allowedPublicOrigin(runtime, request) {
  if (!runtime.publicOrigin) return false;
  const origin = request.headers.origin;
  return sameBrowserOrigin(origin, runtime.publicOrigin);
}

function respondText(response, status, text) {
  const body = Buffer.from(text);
  response.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length,
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}

function serveAsset(request, response, publicDir, page) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' }).end();
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url, 'http://chat.invalid').pathname);
  } catch {
    respondText(response, 400, 'Invalid asset path.');
    return;
  }

  if (pathname === '/') pathname = '/index.html';
  if (page) pathname = page;
  const root = path.resolve(publicDir);
  const filename = path.resolve(root, `.${pathname}`);
  if (filename !== root && !filename.startsWith(`${root}${path.sep}`)) {
    respondText(response, 404, 'Not found.');
    return;
  }

  let stat;
  try {
    stat = fs.statSync(filename);
  } catch {
    respondText(response, 404, 'Not found.');
    return;
  }
  if (!stat.isFile()) {
    respondText(response, 404, 'Not found.');
    return;
  }

  const cacheControl = pathname.startsWith('/assets/')
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';
  response.writeHead(200, {
    'content-type': MIME_TYPES.get(path.extname(filename).toLowerCase()) ?? 'application/octet-stream',
    'cache-control': cacheControl,
    'content-length': stat.size,
    'x-content-type-options': 'nosniff',
  });
  if (request.method === 'HEAD') {
    response.end();
    return;
  }
  fs.createReadStream(filename).on('error', () => response.destroy()).pipe(response);
}

function proxyHttp(request, response, target) {
  const upstream = gatewayHttpRequest(target.gateway, {
    method: 'GET',
    path: target.path,
    headers: request.headers.authorization
      ? { authorization: request.headers.authorization, accept: request.headers.accept ?? '*/*' }
      : { accept: request.headers.accept ?? '*/*' },
  }, (reply) => {
    response.writeHead(reply.statusCode ?? 502, {
      'content-type': reply.headers['content-type'] ?? 'application/octet-stream',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    reply.pipe(response);
  });

  upstream.setTimeout(15000, () => upstream.destroy(new Error('Gateway request timed out')));
  upstream.on('error', () => {
    if (!response.headersSent) respondText(response, 502, 'Gateway unavailable.');
    else response.destroy();
  });
  request.on('aborted', () => upstream.destroy());
  response.on('close', () => upstream.destroy());
  upstream.end();
}

function proxyWebSocket(request, socket, head, target) {
  const headers = {
    host: new URL(target.gateway).host,
    connection: 'Upgrade',
    upgrade: 'websocket',
    'sec-websocket-key': String(request.headers['sec-websocket-key'] ?? ''),
    'sec-websocket-version': String(request.headers['sec-websocket-version'] ?? ''),
  };
  if (typeof request.headers.origin === 'string') headers.origin = request.headers.origin;
  if (request.headers['sec-websocket-protocol']) {
    headers['sec-websocket-protocol'] = request.headers['sec-websocket-protocol'];
  }

  const upstream = gatewayHttpRequest(target.gateway, { method: 'GET', path: target.path, headers });
  upstream.on('upgrade', (reply, remote, remoteHead) => {
    const statusText = reply.statusMessage || 'Switching Protocols';
    const headerLines = [];
    for (const [name, value] of Object.entries(reply.headers)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined) headerLines.push(`${name}: ${item}`);
      }
    }
    socket.write(`HTTP/1.1 ${reply.statusCode} ${statusText}\r\n${headerLines.join('\r\n')}\r\n\r\n`);
    if (remoteHead.length) socket.write(remoteHead);
    if (head.length) remote.write(head);
    socket.pipe(remote).pipe(socket);
    socket.on('error', () => remote.destroy());
    remote.on('error', () => socket.destroy());
    socket.on('close', () => remote.destroy());
    remote.on('close', () => socket.destroy());
  });
  upstream.on('response', (reply) => {
    socket.end(`HTTP/1.1 ${reply.statusCode ?? 502} Gateway Refused\r\nConnection: close\r\n\r\n`);
    upstream.destroy();
  });
  upstream.on('error', () => socket.destroy());
  socket.on('close', () => upstream.destroy());
  upstream.end();
}

export function createChatServer({
  rootDir = process.cwd(),
  publicDir = path.resolve(rootDir, 'public'),
  releaseInfo,
  environment = process.env,
} = {}) {
  const runtime = loadRuntimeConfig(environment);
  const manifest = releaseInfo ?? JSON.parse(fs.readFileSync(path.resolve(rootDir, 'release.json'), 'utf8'));

  let summaries;
  try { summaries = new ActivitySummaryStore(summaryConfiguration(environment)); }
  catch { console.warn('Activity summary storage is unavailable; original text remains available.'); }

  return http.createServer((request, response) => {
    const parsedRequest = new URL(request.url ?? '/', 'http://chat.invalid');
    if (parsedRequest.pathname === '/chat-config.json') {
      const submitter = tailnetSubmitter(request.headers);
      writeJson(response, 200, {
        ...runtime.configuredTarget,
        ...(submitter ? { submitter } : {}),
      });
      return;
    }
    if (parsedRequest.pathname === '/__chat/version') {
      writeJson(response, 200, {
        product: 'tightbeam-chat',
        tag: manifest.tag,
        sourceCommit: manifest.sourceCommit,
        gatewayCompatibility: {
          supportedVersions: manifest.gatewayCompatibility?.supportedVersions ?? [],
        },
      });
      return;
    }
    if (parsedRequest.pathname.startsWith('/__chat/')) {
      if (!allowedPublicOrigin(runtime, request)) {
        response.writeHead(403, { 'cache-control': 'no-store' }).end();
        return;
      }
      if (parsedRequest.pathname === '/__chat/summaries') {
        if (!summaries) { response.writeHead(503).end(); return; }
        void serveSummaries(request, response, summaries);
        return;
      }
      const acting = actingRuntime(runtime, headerChatUser(request.headers[CHAT_USER_HEADER]));
      if (!acting) {
        writeJson(response, 400, { error: { code: 'invalid_chat_user' } });
        return;
      }
      void serviceHttp(request, response, acting);
      return;
    }
    if (parsedRequest.pathname.startsWith('/gateway/')) {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET', 'cache-control': 'no-store' }).end();
        return;
      }
      if (!allowedPublicOrigin(runtime, request)) {
        response.writeHead(403, { 'cache-control': 'no-store' }).end();
        return;
      }
      const target = parseBridgeTarget(request.url ?? '');
      if (!target || target.websocket) {
        response.writeHead(404, { 'cache-control': 'no-store' }).end();
        return;
      }
      proxyHttp(request, response, target);
      return;
    }
    const tunerPage = parsedRequest.pathname === '/tuner' || parsedRequest.pathname === '/tuner.html';
    // The work item viewer, including the legacy query-based address.
    const viewerPage = parsedRequest.pathname === '/work-item' || parsedRequest.pathname === '/work-item.html' ||
      /^\/work-items\/[^/]+$/.test(parsedRequest.pathname);
    serveAsset(request, response, publicDir, tunerPage ? '/tuner.html' : viewerPage ? '/work-item.html' : undefined);
  }).on('close', () => summaries?.close()).on('upgrade', (request, socket, head) => {
    const parsedRequest = new URL(request.url ?? '/', 'http://chat.invalid');
    if (parsedRequest.pathname.startsWith('/__chat/')) {
      if (!allowedPublicOrigin(runtime, request) || request.method !== 'GET' ||
          request.headers.upgrade?.toLowerCase() !== 'websocket' ||
          request.headers['sec-websocket-version'] !== '13' ||
          typeof request.headers['sec-websocket-key'] !== 'string') {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      if (!serviceReady(runtime)) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        return;
      }
      // Browsers cannot set WebSocket headers, so a person's user travels as a query parameter.
      const users = parsedRequest.searchParams.getAll(CHAT_USER_PARAMETER);
      const acting = users.length > 1 ? undefined : actingRuntime(runtime, users[0]);
      if (!acting) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        return;
      }
      parsedRequest.searchParams.delete(CHAT_USER_PARAMETER);
      const target = parseServiceWebSocketTarget(`${parsedRequest.pathname}${parsedRequest.search}`, acting);
      if (!target) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        return;
      }
      const gateway = acting.gateways.get(target.gatewayOrigin);
      if (!gateway?.available) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        return;
      }
      proxyServiceWebSocket(request, socket, head, target, acting, gateway);
      return;
    }
    if (!parsedRequest.pathname.startsWith('/gateway/')) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!allowedPublicOrigin(runtime, request) || request.method !== 'GET' ||
        request.headers.upgrade?.toLowerCase() !== 'websocket' ||
        request.headers['sec-websocket-version'] !== '13' ||
        typeof request.headers['sec-websocket-key'] !== 'string') {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const target = parseBridgeTarget(request.url ?? '');
    if (!target?.websocket) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    proxyWebSocket(request, socket, head, target);
  });
}

export function startChatServer({ environment = process.env, rootDir = process.cwd() } = {}) {
  const server = createChatServer({ rootDir, environment });
  server.listen(4178, '127.0.0.1');
  return server;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : undefined;
if (invokedPath === import.meta.url) {
  try {
    startChatServer();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Chat server failed to start.'}\n`);
    process.exitCode = 1;
  }
}
