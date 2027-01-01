import type {
  WorkItemReviewVerdict, WorkItemStepWitness, WorkItemWitnessBlockAccess, WorkItemWitnessCommit, WorkItemWitnessEntry, WorkItemWitnessPage,
  WorkItemWitnessAuthority, WorkItemWitnessResult, WorkItemWitnessState, WorkItemWitnessUnavailable,
} from './types';

const STATES: ReadonlySet<unknown> = new Set<WorkItemWitnessState>(['awaiting', 'satisfied', 'contradicted', 'stale', 'unknown']);
const MODES: ReadonlySet<unknown> = new Set<WorkItemWitnessResult['mode']>(['occurrence', 'current']);
const AUTHORITIES: ReadonlySet<unknown> = new Set<WorkItemWitnessResult['authority']>(
  ['runner', 'adapter', 'sentinel', 'artifact', 'review', 'decision']);
const ACCESS: ReadonlySet<unknown> = new Set<WorkItemWitnessResult['access']>(['visible', 'withheld', 'unavailable', 'check']);
const REPORTERS: ReadonlySet<unknown> = new Set(['agent', 'human', 'process']);

const UNAVAILABLE: WorkItemWitnessUnavailable = Object.freeze({ unavailable: true });

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === 'string' && value !== '';
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const time = (value: unknown): value is number | null => value === null || count(value);

function result(value: unknown): WorkItemWitnessResult | undefined {
  if (!isRow(value)) return undefined;
  const { generation, bindingVersion, mode, authority, state, reason, asOf, access } = value;
  if (!id(value.id) || !count(generation) || !count(bindingVersion) || !MODES.has(mode) || !AUTHORITIES.has(authority) ||
      !STATES.has(state) || !(reason === null || typeof reason === 'string') || !time(asOf) || !ACCESS.has(access)) return undefined;
  return Object.freeze({ id: value.id, generation, bindingVersion, mode, authority, state, reason, asOf, access }) as WorkItemWitnessResult;
}

/**
 * A step's evidence as the Gateway sends it in version 1. Every field must be present and
 * of its stated type and value. Anything else is unavailable: a later version, a value this
 * Chat does not know, or a step said to be satisfied while one of its results is not.
 * It is never read in part, because a part could show as proved what the whole does not.
 * Fields this version does not name are ignored.
 */
export function decodeStepWitness(value: unknown): WorkItemStepWitness | WorkItemWitnessUnavailable | undefined {
  if (value === undefined) return undefined;
  if (!isRow(value) || value.v !== 1 || !id(value.incarnation) || !STATES.has(value.state) || !time(value.reportedAt) ||
      !Array.isArray(value.results)) return UNAVAILABLE;
  const by = value.reportedBy;
  if (by !== null && !(isRow(by) && REPORTERS.has(by.kind) && (by.relation === 'you' || by.relation === 'other' || by.relation === null))) {
    return UNAVAILABLE;
  }
  const results: WorkItemWitnessResult[] = [];
  const seen = new Set<string>();
  for (const entry of value.results) {
    const row = result(entry);
    if (!row || seen.has(row.id)) return UNAVAILABLE;
    seen.add(row.id);
    results.push(row);
  }
  if (value.state === 'satisfied' && (!results.length || results.some(row => row.state !== 'satisfied'))) return UNAVAILABLE;
  return Object.freeze({ v: 1, incarnation: value.incarnation, state: value.state as WorkItemWitnessState,
    reportedAt: value.reportedAt as number | null,
    reportedBy: by === null ? null : Object.freeze({ kind: by.kind, relation: by.relation }) as WorkItemStepWitness['reportedBy'],
    results: Object.freeze(results) });
}

const BLOCK_ACCESS: ReadonlySet<unknown> = new Set<WorkItemWitnessBlockAccess>(['visible', 'withheld', 'unavailable']);
const VERDICTS: ReadonlySet<unknown> = new Set<WorkItemReviewVerdict>(['reviewed-clean', 'changes-requested', 'verified', 'verification-failed']);

function commits(value: unknown): readonly WorkItemWitnessCommit[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: WorkItemWitnessCommit[] = [];
  for (const row of value) {
    if (!isRow(row) || !id(row.repo) || typeof row.commit !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(row.commit)) return undefined;
    out.push(Object.freeze({ repo: row.repo, commit: row.commit }));
  }
  return Object.freeze(out);
}

type ReviewObservation = NonNullable<NonNullable<WorkItemWitnessEntry['observation']>['review']>;

function entry(value: unknown): WorkItemWitnessEntry | WorkItemWitnessUnavailable {
  if (!isRow(value) || !id(value.stepId) || !id(value.incarnation) || !id(value.expectationId) || !count(value.generation) ||
      !count(value.bindingVersion) || !count(value.atVersion) || typeof value.current !== 'boolean' || !STATES.has(value.state) ||
      !(value.reason === null || typeof value.reason === 'string') || !isRow(value.declaration) || !BLOCK_ACCESS.has(value.declaration.access) ||
      !(value.observation === null || (isRow(value.observation) && BLOCK_ACCESS.has(value.observation.access)))) return UNAVAILABLE;
  const asked = value.declaration.review;
  const askedCommits = isRow(asked) ? commits(asked.commits) : undefined;
  if (asked !== undefined && (value.declaration.access !== 'visible' || !isRow(asked) || !VERDICTS.has(asked.want) || !askedCommits)) return UNAVAILABLE;
  const seen = value.observation?.review;
  const seenCommits = isRow(seen) ? commits(seen.commits) : undefined;
  const by = isRow(seen) ? seen.by : undefined;
  if (seen !== undefined && (value.observation!.access !== 'visible' || !isRow(seen) || !count(seen.at) || !VERDICTS.has(seen.verdict) || !seenCommits ||
      !(by === null || (isRow(by) && REPORTERS.has(by.kind) && (by.relation === 'you' || by.relation === 'other' || by.relation === null) &&
        (by.sessionKey === null || typeof by.sessionKey === 'string'))))) return UNAVAILABLE;
  return Object.freeze({ stepId: value.stepId, incarnation: value.incarnation, expectationId: value.expectationId,
    generation: value.generation, bindingVersion: value.bindingVersion, atVersion: value.atVersion, current: value.current,
    state: value.state as WorkItemWitnessState, reason: value.reason,
    declaration: Object.freeze({ access: value.declaration.access as WorkItemWitnessBlockAccess,
      ...(isRow(asked) ? { review: Object.freeze({ want: asked.want as WorkItemReviewVerdict, commits: askedCommits! }) } : {}) }),
    observation: value.observation === null ? null : Object.freeze({ access: value.observation.access as WorkItemWitnessBlockAccess,
      ...(isRow(seen) ? { review: Object.freeze({ at: seen.at as number, verdict: seen.verdict as WorkItemReviewVerdict, commits: seenCommits!,
        by: isRow(by) ? Object.freeze({ kind: by.kind, relation: by.relation, sessionKey: by.sessionKey }) as ReviewObservation['by'] : null }) } : {}) }),
  });
}

/**
 * A page of one step's entries, as Chat's server passes it. The page is unusable unless it
 * says which work item version it was read at. Each entry is read strictly and whole: one
 * that is not is unavailable, and the others still stand.
 */
export function decodeWitnessPage(value: unknown): WorkItemWitnessPage | undefined {
  if (!isRow(value) || !count(value.rowVersion) || !Array.isArray(value.entries)) return undefined;
  return Object.freeze({ rowVersion: value.rowVersion, entries: Object.freeze(value.entries.map(entry)), hasOlder: value.hasOlder === true });
}

/**
 * What a reviewer's verdict said of the revisions it names, to follow who gave it: "approved
 * example/widget at 0123456789ab", "asked for changes on …", "found that … failed verification".
 * Evidence that is incomplete names no revision, and the words say so.
 */
export function reviewVerdictWords(verdict: WorkItemReviewVerdict, revisions: string): string {
  const none = ', with no revision recorded';
  switch (verdict) {
    case 'reviewed-clean': return revisions ? `approved ${revisions}` : `approved${none}`;
    case 'changes-requested': return revisions ? `asked for changes on ${revisions}` : `asked for changes${none}`;
    case 'verified': return revisions ? `verified ${revisions}` : `verified${none}`;
    case 'verification-failed': return revisions ? `found that ${revisions} failed verification` : `found that verification failed${none}`;
  }
}

/** An exact revision as a reader can check it: the repository's own name and the commit's first twelve characters. */
export function commitWords(row: WorkItemWitnessCommit): string {
  return `${row.repo.split('/').slice(-2).join('/')} at ${row.commit.slice(0, 12)}`;
}

/**
 * One result in a word or two. A review is a judgment and a tool's report is a report; neither
 * is called more. Where the kind of source is not known, the words name no kind at all.
 */
export function witnessResultWords(row: { readonly state: WorkItemWitnessState; readonly authority: WorkItemWitnessAuthority | undefined }): string {
  const review = row.authority === 'review';
  switch (row.state) {
    case 'satisfied': return review ? 'Reviewed' : row.authority === 'adapter' ? 'Tool reported' : row.authority === 'decision' ? 'Choice matched'
      : row.authority === undefined ? 'Evidence matched' : 'Witnessed';
    case 'awaiting': return 'Waiting for evidence';
    case 'contradicted': return review ? 'Review says otherwise' : 'Evidence says otherwise';
    case 'stale': return review ? 'Changed since review' : 'Changed since this evidence';
    case 'unknown': return 'Evidence unknown';
  }
}

/** A step's evidence in a word or two, for its row. */
export function witnessWords(witness: WorkItemStepWitness | WorkItemWitnessUnavailable): string {
  if ('unavailable' in witness) return 'Evidence unavailable';
  const { results, state } = witness;
  // Results that all say the same thing are said once, in their own words.
  const words = new Set(results.map(witnessResultWords));
  if (words.size === 1 && results.every(row => row.state === state)) return [...words][0];
  switch (state) {
    case 'satisfied': return 'Witnessed';
    case 'awaiting': return 'Waiting for evidence';
    case 'contradicted': return 'Evidence says otherwise';
    case 'stale': return 'Changed since this evidence';
    case 'unknown': return 'Evidence unknown';
  }
}

const REASONS: Readonly<Record<string, string>> = {
  unavailable: 'Its source could not be read.', incomplete: 'It is incomplete.',
  withdrawn: 'It was withdrawn.', conflicting: 'Its sources disagree.',
};

/** Why a result is unknown, for the reasons this Chat knows; nothing for any other. */
export function witnessReasonWords(row: Pick<WorkItemWitnessResult, 'state' | 'reason'>): string | undefined {
  return row.state === 'unknown' && row.reason !== null ? REASONS[row.reason] : undefined;
}

/** Whether the receipt behind a result is kept from the reader, or cannot be read at all. */
export function witnessAccessWords(row: Pick<WorkItemWitnessResult, 'access'>): string | undefined {
  return row.access === 'withheld' ? 'Receipt restricted.' : row.access === 'unavailable' ? 'Receipt unavailable.' : undefined;
}
