import { describe, expect, it } from 'vitest';
import { decodeWorkItemSummary } from '../src/public019';
import { planStepViews } from '../src/workItemPlan';
import { commitWords, decodeStepWitness, decodeWitnessPage, reviewVerdictWords, witnessAccessWords, witnessReasonWords, witnessResultWords, witnessWords } from '../src/workItemWitness';
import type { WorkItemStepWitness, WorkItemWitnessResult } from '../src/types';

const result = (patch: Record<string, unknown> = {}) => ({ id: 'review', generation: 1, bindingVersion: 2, mode: 'current',
  authority: 'review', state: 'satisfied', reason: null, asOf: 9, access: 'check', ...patch });
const witness = (patch: Record<string, unknown> = {}) => ({ v: 1, incarnation: 'inc-1', state: 'satisfied', reportedAt: 5,
  reportedBy: { kind: 'agent', relation: 'other' }, results: [result()], ...patch });
const UNAVAILABLE = { unavailable: true };

describe('a step’s evidence, version 1', () => {
  it('is nothing when the step sends none', () => {
    expect(decodeStepWitness(undefined)).toBeUndefined();
  });

  it('reads every named field, and ignores fields this version does not name', () => {
    expect(decodeStepWitness(witness({ later: 'field', results: [result({ later: 'field' })] }))).toEqual(witness());
    expect(decodeStepWitness(witness({ state: 'awaiting', reportedAt: null, reportedBy: null, results: [] })))
      .toEqual(witness({ state: 'awaiting', reportedAt: null, reportedBy: null, results: [] }));
    expect(decodeStepWitness(witness({ reportedBy: { kind: 'human', relation: 'you' } }))).toMatchObject({ reportedBy: { kind: 'human', relation: 'you' } });
    expect(decodeStepWitness(witness({ reportedBy: { kind: 'process', relation: null } }))).toMatchObject({ reportedBy: { kind: 'process', relation: null } });
    for (const state of ['awaiting', 'contradicted', 'stale', 'unknown']) {
      expect(decodeStepWitness(witness({ state, results: [result({ state, reason: 'withdrawn', asOf: null, access: 'withheld', mode: 'occurrence', authority: 'runner' })] })), state)
        .toMatchObject({ state, results: [{ state, reason: 'withdrawn', asOf: null, access: 'withheld', mode: 'occurrence', authority: 'runner' }] });
    }
  });

  it.each([
    ['a later version', witness({ v: 2 })], ['no version', witness({ v: undefined })], ['a version as text', witness({ v: '1' })],
    ['null', null], ['a list', []], ['text', 'satisfied'], ['the server’s mark for evidence it could not read', UNAVAILABLE],
    ['no incarnation', witness({ incarnation: '' })], ['a numeric incarnation', witness({ incarnation: 7 })],
    ['a state it does not know', witness({ state: 'sealed' })], ['a report time as text', witness({ reportedAt: '5' })],
    ['a fractional report time', witness({ reportedAt: 5.5 })], ['no report author field', witness({ reportedBy: undefined })],
    ['an author kind it does not know', witness({ reportedBy: { kind: 'robot', relation: null } })],
    ['a relation it does not know', witness({ reportedBy: { kind: 'agent', relation: 'friend' } })],
    ['no results', witness({ results: undefined })], ['a result that is not a record', witness({ results: [7] })],
    ['a result without an id', witness({ results: [result({ id: '' })] })],
    ['two results with one id', witness({ results: [result(), result()] })],
    ['a generation as text', witness({ results: [result({ generation: '1' })] })],
    ['a negative binding version', witness({ results: [result({ bindingVersion: -1 })] })],
    ['a mode it does not know', witness({ results: [result({ mode: 'always' })] })],
    ['an authority it does not know', witness({ results: [result({ authority: 'rumor' })] })],
    ['a result state it does not know', witness({ results: [result({ state: 'passed' })] })],
    ['a reason that is not text', witness({ results: [result({ reason: 7 })] })], ['no reason field', witness({ results: [result({ reason: undefined })] })],
    ['a time as text', witness({ results: [result({ asOf: 'now' })] })], ['an access it does not know', witness({ results: [result({ access: 'open' })] })],
    // A step cannot be satisfied unless everything it asks for is.
    ['satisfied with nothing asked for', witness({ results: [] })],
    ['satisfied over a result that is not', witness({ results: [result(), result({ id: 'tool', state: 'awaiting' })] })],
  ])('is unavailable, and never read in part, for %s', (_, value) => {
    expect(decodeStepWitness(value)).toEqual(UNAVAILABLE);
  });

  it('rides on the plan step, apart from its confirmations, and leaves other steps as they were', () => {
    const step = (id: string, more: Record<string, unknown> = {}) => ({ id, title: id, status: 'done', failureReason: null, updatedAt: 3,
      updatedBySession: 'agent:a', updatedByYou: false, updatedByPerson: false, sessionKeys: [], assignmentIds: [],
      confirmations: [{ kind: 'attest', at: 4, summary: null, bySession: 'agent:b', byYou: false, byPerson: false, byProcess: false }], ...more });
    const { plan } = decodeWorkItemSummary({ id: 'wi_1', title: 'Title', state: 'open', started: true, holders: [], failReason: null,
      createdAt: 1, rowVersion: 2, plan: { currentStepIds: [], updatedAt: 3, updatedBySession: 'agent:a', steps: [
        step('legacy'), step('reviewed', { witness: witness() }), step('waiting', { witness: witness({ state: 'awaiting', results: [result({ state: 'awaiting' })] }) }),
        step('newer', { witness: witness({ v: 2 }) }), step('odd', { witness: null }), step('failed', { status: 'failed', witness: witness() }),
        step('early', { status: 'pending', witness: witness() }) ] } });
    expect(plan!.steps.map(row => [row.id, 'witness' in row, row.witness && ('unavailable' in row.witness ? 'unavailable' : row.witness.state)])).toEqual([
      ['legacy', false, undefined], ['reviewed', true, 'satisfied'], ['waiting', true, 'awaiting'], ['newer', true, 'unavailable'],
      ['odd', true, 'unavailable'], ['failed', true, 'satisfied'], ['early', true, 'satisfied']]);
    // A confirmation seals only a step that asks for no evidence. Evidence seals only a done step, and only when satisfied.
    expect(planStepViews(plan!).map(view => [view.step.id, view.mark, view.confirmations.length])).toEqual([
      ['legacy', 'sealed', 1], ['reviewed', 'sealed', 0], ['waiting', 'done', 0], ['newer', 'done', 0], ['odd', 'done', 0],
      ['failed', 'done', 0], ['early', 'todo', 0]]);
  });
});

describe('the words for evidence', () => {
  const row = (patch: Partial<WorkItemWitnessResult>) => ({ ...result(), ...patch }) as WorkItemWitnessResult;
  const step = (state: WorkItemStepWitness['state'], results: readonly WorkItemWitnessResult[]) => ({ ...witness(), state, results }) as WorkItemStepWitness;

  it('names a judgment, a tool’s report and a measurement each as what it is', () => {
    expect((['review', 'adapter', 'decision', 'runner', 'sentinel', 'artifact'] as const).map(authority => witnessResultWords(row({ authority }))))
      .toEqual(['Reviewed', 'Tool reported', 'Choice matched', 'Witnessed', 'Witnessed', 'Witnessed']);
    // Where the kind of source is not known, no kind is named: never a review, a tool report or a measurement.
    expect((['satisfied', 'awaiting', 'contradicted', 'stale', 'unknown'] as const).map(state => witnessResultWords({ state, authority: undefined })))
      .toEqual(['Evidence matched', 'Waiting for evidence', 'Evidence says otherwise', 'Changed since this evidence', 'Evidence unknown']);
    expect((['awaiting', 'contradicted', 'stale', 'unknown'] as const).map(state => witnessResultWords(row({ state }))))
      .toEqual(['Waiting for evidence', 'Review says otherwise', 'Changed since review', 'Evidence unknown']);
    expect((['awaiting', 'contradicted', 'stale', 'unknown'] as const).map(state => witnessResultWords(row({ state, authority: 'sentinel' }))))
      .toEqual(['Waiting for evidence', 'Evidence says otherwise', 'Changed since this evidence', 'Evidence unknown']);
  });

  it('says a step in its results’ own words when they agree, and in general words when they differ', () => {
    expect(witnessWords({ unavailable: true })).toBe('Evidence unavailable');
    expect(witnessWords(step('satisfied', [row({})]))).toBe('Reviewed');
    expect(witnessWords(step('satisfied', [row({}), row({ id: 'tool', authority: 'adapter' })]))).toBe('Witnessed');
    expect(witnessWords(step('stale', [row({ state: 'stale' })]))).toBe('Changed since review');
    expect(witnessWords(step('awaiting', [row({}), row({ id: 'tool', state: 'awaiting' })]))).toBe('Waiting for evidence');
    expect(witnessWords(step('contradicted', [row({}), row({ id: 'check', authority: 'sentinel', state: 'contradicted' })]))).toBe('Evidence says otherwise');
    expect(witnessWords(step('awaiting', []))).toBe('Waiting for evidence');
    expect(witnessWords(step('unknown', []))).toBe('Evidence unknown');
  });

  it('gives a reason only for an unknown result and only one it knows, and says when a receipt is kept back', () => {
    expect(['unavailable', 'incomplete', 'withdrawn', 'conflicting', 'something-new'].map(reason => witnessReasonWords(row({ state: 'unknown', reason }))))
      .toEqual(['Its source could not be read.', 'It is incomplete.', 'It was withdrawn.', 'Its sources disagree.', undefined]);
    expect(witnessReasonWords(row({ state: 'stale', reason: 'withdrawn' }))).toBeUndefined();
    expect((['visible', 'check', 'withheld', 'unavailable'] as const).map(access => witnessAccessWords(row({ access }))))
      .toEqual([undefined, undefined, 'Receipt restricted.', 'Receipt unavailable.']);
  });
});

describe('a page of one step’s entries in the scoped evidence collection', () => {
  const commit = { repo: 'github.com/example/widget', commit: '0123456789abcdef0123456789abcdef01234567' };
  const by = { kind: 'agent', relation: 'other', sessionKey: 'agent:reviewer' };
  const entry = (patch: Record<string, unknown> = {}) => ({ stepId: 'reviewed', incarnation: 'inc-1', expectationId: 'review', generation: 1,
    bindingVersion: 2, atVersion: 7, current: true, state: 'satisfied', reason: null,
    declaration: { access: 'visible', review: { want: 'reviewed-clean', commits: [commit] } },
    observation: { access: 'visible', review: { at: 9, verdict: 'reviewed-clean', commits: [commit], by } }, ...patch });
  const page = (entries: unknown[], patch: Record<string, unknown> = {}) => ({ rowVersion: 7, entries, hasOlder: false, ...patch });

  it('reads every named field, and ignores fields this version does not name', () => {
    expect(decodeWitnessPage(page([entry({ later: 'field' })], { later: 'field' }))).toEqual(page([entry()]));
    expect(decodeWitnessPage(page([entry({ current: false, state: 'awaiting', observation: null })], { hasOlder: true })))
      .toEqual(page([entry({ current: false, state: 'awaiting', observation: null })], { hasOlder: true }));
    expect(decodeWitnessPage(page([entry({ observation: { access: 'visible', review: { at: 9, verdict: 'changes-requested', commits: [], by: null } } })])))
      .toMatchObject({ entries: [{ observation: { review: { verdict: 'changes-requested', commits: [], by: null } } }] });
    expect(decodeWitnessPage(page([]))).toEqual(page([]));
  });

  it('keeps a withheld block to its access state alone', () => {
    const withheld = entry({ declaration: { access: 'withheld' }, observation: { access: 'withheld' } });
    expect(decodeWitnessPage(page([withheld]))).toEqual(page([withheld]));
    expect(decodeWitnessPage(page([entry({ observation: { access: 'unavailable' } })]))).toMatchObject({ entries: [{ observation: { access: 'unavailable' } }] });
  });

  it.each([
    ['no step', { stepId: '' }],
    ['a generation that is not a whole number', { generation: 1.5 }],
    ['a version as text', { atVersion: '7' }],
    ['no word on whether it is current', { current: undefined }],
    ['a state this version does not know', { state: 'approved' }],
    ['an access this version does not know', { declaration: { access: 'public' } }],
    ['no declaration', { declaration: null }],
    ['a review inside a withheld block', { observation: { access: 'withheld', review: { at: 9, verdict: 'reviewed-clean', commits: [commit], by } } }],
    ['a verdict this version does not know', { observation: { access: 'visible', review: { at: 9, verdict: 'approved', commits: [commit], by } } }],
    ['a revision that is not a whole commit', { observation: { access: 'visible', review: { at: 9, verdict: 'reviewed-clean', commits: [{ ...commit, commit: '0123456' }], by } } }],
    ['a reviewer of a kind this version does not know', { observation: { access: 'visible', review: { at: 9, verdict: 'reviewed-clean', commits: [commit], by: { ...by, kind: 'robot' } } } }],
    ['a wanted verdict this version does not know', { declaration: { access: 'visible', review: { want: 'approved', commits: [commit] } } }],
  ])('makes one entry unavailable when it has %s, and the others still stand', (_name, patch) => {
    expect(decodeWitnessPage(page([entry(patch), entry()]))).toEqual(page([UNAVAILABLE, entry()]));
  });

  it.each([
    ['nothing', undefined],
    ['no version it was read at', page([entry()], { rowVersion: undefined })],
    ['entries that are not a list', page([], { entries: {} })],
  ])('is unusable as %s', (_name, value) => {
    expect(decodeWitnessPage(value)).toBeUndefined();
  });

  it('puts a verdict and an exact revision in plain words', () => {
    const verdicts = ['reviewed-clean', 'changes-requested', 'verified', 'verification-failed'] as const;
    // Each reads as a sentence after who gave it, with the revision it was given on.
    expect(verdicts.map(verdict => reviewVerdictWords(verdict, 'example/widget at 0123456789ab'))).toEqual([
      'approved example/widget at 0123456789ab', 'asked for changes on example/widget at 0123456789ab',
      'verified example/widget at 0123456789ab', 'found that example/widget at 0123456789ab failed verification']);
    // Evidence that is incomplete names no revision.
    expect(verdicts.map(verdict => reviewVerdictWords(verdict, ''))).toEqual([
      'approved, with no revision recorded', 'asked for changes, with no revision recorded',
      'verified, with no revision recorded', 'found that verification failed, with no revision recorded']);
    expect(commitWords(commit)).toBe('example/widget at 0123456789ab');
    expect(commitWords({ repo: 'widget', commit: commit.commit })).toBe('widget at 0123456789ab');
  });
});
