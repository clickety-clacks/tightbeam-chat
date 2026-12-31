import type {
  WorkItemStepWitness, WorkItemWitnessResult, WorkItemWitnessState, WorkItemWitnessUnavailable,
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

/** One result in a word or two. A review is a judgment and a tool's report is a report; neither is called more. */
export function witnessResultWords(row: Pick<WorkItemWitnessResult, 'state' | 'authority'>): string {
  const review = row.authority === 'review';
  switch (row.state) {
    case 'satisfied': return review ? 'Reviewed' : row.authority === 'adapter' ? 'Tool reported' : row.authority === 'decision' ? 'Approved' : 'Witnessed';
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
