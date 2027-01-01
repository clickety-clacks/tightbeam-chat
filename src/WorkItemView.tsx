import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { formatVisibleIds } from './activityPresentation';
import { stripProvenanceMarkup } from './displayText';
import type {
  AgentLastMessage, AgentNames, ChainStep, WorkItemActivityEvent, WorkItemCard, WorkItemRecord, WorkItemSheetData, WorkItemSheetTransport, WorkItemViewTransport,
} from './workItemChain';
import {
  agentSteps, buildChainGraph, captionLines, connectedNodes, lastClosed, layoutChain, stepLinks, type ChainGraph, type ChainLayout, type ChainNode, type ChainNodeState,
} from './workItemGraph';
import { chainGlyphs, GlyphMark, ViewIcon, viewIcons, type Glyph } from './workItemGlyphs';
import { foldHiding, planRows, planStepViews, type PlanStepView } from './workItemPlan';
import type { WorkItemPillState } from './workItemPills';
import { agoText, clockText, untilText } from './workItemTime';
import type { WorkItemPlan, WorkItemPlanConfirmation, WorkItemStepWitness, WorkItemSummary, WorkItemWitnessEntry, WorkItemWitnessPage, WorkItemWitnessResult } from './types';
import { commitWords, reviewVerdictWords, witnessAccessWords, witnessReasonWords, witnessResultWords, witnessWords } from './workItemWitness';
import './workItemView.css';

const plain = (value: string): string => formatVisibleIds(stripProvenanceMarkup(value)).replace(/\s+/g, ' ').trim();

/**
 * Where an agent's own chat opens. `here` is the conversation this view was opened from, so
 * the link returns to it. `newTab` leaves this page open, as web links in messages do.
 */
export interface AgentChatLink { readonly href: string; readonly here?: boolean; readonly newTab?: boolean }

export interface WorkItemViewProps {
  readonly id: string;
  readonly titleId: string;
  readonly item?: WorkItemSummary;
  readonly plan?: WorkItemPlan;
  /** The state the tag shows, and its words. */
  readonly shown: WorkItemPillState;
  readonly stateWords: string;
  readonly stateIcon: ReactNode;
  readonly status: 'looking' | 'failed' | 'gone' | 'ready' | 'updated';
  /** What was read of the item's agents, kept current; absent until it is read. */
  readonly data?: WorkItemSheetData;
  /** How finished work ended, in a sentence. */
  readonly ending?: string | false;
  readonly names: AgentNames;
  readonly now: number;
  readonly transport: Partial<WorkItemViewTransport> & Partial<Pick<WorkItemSheetTransport, 'readAgentName'>>;
  /** A plan step to open the view at. */
  readonly focusStep?: string;
  /**
   * The connection was lost, a notice was missed or a later read failed, and the item has not
   * been read again: evidence, and every seal it earns, is shown as last read, not as it stands now.
   */
  readonly evidencePast?: boolean;
  /** Whether the item will be read again on its own. Where it will not, the view does not say that it is. */
  readonly evidenceReread?: boolean;
  /** The item's short ID as its own control: the link to its page, or Copy ID on that page. */
  readonly idControl?: ReactNode;
  /** The full ID as the same control, for the record. */
  readonly fullId?: ReactNode;
  readonly idNotice?: ReactNode;
  readonly onInsert?: () => void;
  readonly onRetry: () => void;
  /** Back to chat. Absent on the standalone page, which has nothing to return to. */
  readonly onClose?: () => void;
  readonly fullScreen?: boolean;
  readonly agentChat?: (sessionKey: string) => AgentChatLink | undefined;
  /**
   * Follows one agent's own turns while it is selected: `heard` is called when one ends, so
   * what the agent last said is read again. The returned function stops following.
   */
  readonly followAgent?: (sessionKey: string, heard: () => void) => () => void;
  readonly onWebLinkClick?: (url: URL) => boolean;
}

type Text = readonly (string | { readonly b: string })[];
const rich = (text: Text): ReactNode => text.map((part, at) => typeof part === 'string' ? part : <b key={at}>{part.b}</b>);
const flat = (text: Text): string => text.map(part => typeof part === 'string' ? part : part.b).join('');

const TONES: Readonly<Record<ChainNodeState, string>> = {
  working: 'working', waiting: 'waiting', you: 'you', done: 'done', idle: 'idle', unknown: 'idle',
};
/** A card that was revoked or given up is not shown in the colour of finished work. */
const toneOf = (node: ChainNode): string => node.state === 'done' && node.outcome !== 'completed' ? 'idle' : TONES[node.state];
const PILL_TONES: Readonly<Record<WorkItemPillState, string>> = {
  'not-started': 'idle', held: 'working', working: 'working', 'between-hands': 'idle', done: 'done', failed: 'failed',
  shelved: 'idle', waiting: 'waiting', you: 'you',
};

/** How long, as a symbol's caption has room for: "4m", "3h 12m", "2d". */
function shortDuration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
  return `${Math.floor(hours / 24)}d`;
}

/** A recorded reason, ending as a sentence does. */
const sentence = (text: string): string => { const said = plain(text); return /[.!?…]$/.test(said) ? said : `${said}.`; };
const clip = (text: string, most: number): string => text.length > most ? `${text.slice(0, Math.max(1, most - 1)).trimEnd()}…` : text;
const joinNames = (names: readonly string[]): Text => names.flatMap((name, at): (string | { b: string })[] =>
  [...(at === 0 ? [] : [at === names.length - 1 ? ' and ' : ', ']), { b: name }]);

const SEAL = `M${Array.from({ length: 24 }, (_, at) => {
  const radius = at % 2 ? 9.5 : 11.3;
  const angle = at * Math.PI / 12;
  return `${(12 + radius * Math.sin(angle)).toFixed(2)} ${(12 - radius * Math.cos(angle)).toFixed(2)}`;
}).join('L')}Z`;

type StepMark = PlanStepView['mark'] | 'failed';
const MARK_WORDS: Readonly<Record<StepMark, string>> = {
  sealed: 'Done and independently confirmed', done: 'Marked done', failed: 'Failed', now: 'In progress', todo: 'Not started',
};

function Marker({ mark, folded = false, words = MARK_WORDS[mark] }: { readonly mark: StepMark; readonly folded?: boolean; readonly words?: string }) {
  return <span className="tb-chat-wi-marker" data-mark={mark} data-folded={folded || undefined} role="img" aria-label={words} title={words}>
    {mark === 'sealed' ? <svg className="tb-chat-wi-seal" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d={SEAL} /><path d="m7.6 12.4 3 3 5.8-6.2" /></svg>
      : mark === 'todo' ? null : <ViewIcon name={mark} />}
  </span>;
}

/** Who confirmed a step, in words; undefined when the Gateway verified it but keeps who private. */
function confirmer(row: WorkItemPlanConfirmation, name: (key: string) => string | undefined): string | undefined {
  if (row.bySession) return name(row.bySession) ?? 'another agent';
  if (row.byYou) return row.kind === 'decisionRequest' ? 'your reply' : 'you';
  if (row.byPerson) return row.kind === 'decisionRequest' ? 'a person’s reply' : 'another person';
  if (row.byProcess) return 'an automated check';
  return undefined;
}

/** Who reported a step that asks for evidence, without a name; undefined when the Gateway keeps who private. */
function reporter(witness: WorkItemStepWitness): string | undefined {
  const by = witness.reportedBy;
  if (!by) return undefined;
  return by.relation === 'you' ? 'You' : by.kind === 'agent' ? 'The agent' : by.kind === 'human' ? 'Someone' : 'An automated process';
}

/** Each symbol's words: its name, the line under it, and what the readout says of it. */
function useChainWords(graph: ChainGraph, names: AgentNames, now: number) {
  // Names arrive after the agents they name; the words follow each one as it comes.
  const known = graph.order.map(id => { const key = graph.nodes.get(id)!.sessionKey; return (key && names.get(key)) || ''; }).join('\n');
  return useMemo(() => {
    const name = (node: ChainNode): string => {
      if (node.kind === 'event') {
        const [wait] = node.steps;
        if (node.event === 'you') return 'You';
        if (node.event === 'answer' && wait?.kind === 'wait' && wait.target.kind === 'agent') return plain(wait.target.agent);
        return node.event === 'timer' ? 'Timer' : node.event === 'item' ? 'Work item' : 'Notice';
      }
      const known = node.sessionKey && names.get(node.sessionKey);
      if (known) return plain(known);
      const [first] = node.steps;
      if (first && 'agent' in first && first.agent && first.agent !== 'An agent') return plain(first.agent);
      return node.owner ? 'Delivery owner' : 'An agent';
    };
    const subject = (node: ChainNode): string | undefined => {
      const subjects = [...new Set((node.cards.some(card => card.open) ? node.cards.filter(card => card.open) : node.cards)
        .flatMap(card => card.subject ? [plain(card.subject)] : []))];
      return subjects.length ? subjects[0] + (subjects.length > 1 ? ` and ${subjects.length - 1} more` : '') : undefined;
    };
    const role = (node: ChainNode): string => {
      if (node.kind === 'event') {
        return node.event === 'you' ? 'Decision request' : node.event === 'timer' ? 'Timed wake' : node.event === 'answer' ? 'Question to an agent'
          : node.event === 'item' ? 'Notice about other work' : 'Notice';
      }
      return node.owner ? 'Delivery owner' : subject(node) ?? (node.review ? 'Review' : 'Assignment');
    };
    /** The line under a symbol, and the fuller one in the readout. */
    const status = (node: ChainNode, full: boolean): string => {
      const [first] = node.steps;
      if (node.kind === 'event') {
        if (node.event === 'you') return full ? 'Decision needed' : 'Decision';
        if (node.event === 'timer') {
          if (first?.kind === 'wait' && first.until !== null && !full) return clockText(first.until, now);
          return first?.kind === 'wait' && first.recurring ? 'Recurring' : 'Timer set';
        }
        if (node.event === 'answer') return full ? 'Awaiting an answer' : 'Answer';
        if (full) return 'Awaited';
        return first?.kind === 'wait' && first.target.kind === 'item' ? plain(first.target.title)
          : first?.kind === 'wait' && first.target.kind === 'notice' ? plain(first.target.name) : 'Awaited';
      }
      switch (node.state) {
        case 'working': return first?.kind === 'queued' ? 'Starting'
          : first?.kind === 'running' && first.since !== null && full ? `Working · ${shortDuration(now - first.since)}` : 'Working';
        case 'waiting': return 'Waiting';
        case 'done': return node.outcome === 'completed' ? 'Finished' : node.outcome === 'revoked' ? 'Revoked'
          : node.outcome === 'surrendered' ? 'Surrendered' : 'Closed';
        case 'idle': return first?.kind === 'retired' ? 'Retired'
          : full && first?.kind === 'idle' && first.endedAt !== null ? `Idle · ${shortDuration(now - first.endedAt)}` : 'Idle';
        default: return '';
      }
    };
    return { name, subject, role, status };
  }, [graph, names, now, known]);
}
type ChainWords = ReturnType<typeof useChainWords>;

/** What follows a wait, as far as it was read. */
function after(steps: readonly ChainStep[], now: number): Text {
  const out: (string | { b: string })[] = [];
  for (const step of steps) {
    switch (step.kind) {
      case 'running': out.push(' ', { b: plain(step.agent) }, step.tied ? ' is running a turn on it now.' : ' is running a turn now, not tied to this work.'); break;
      case 'queued': out.push(' ', { b: plain(step.agent) }, ' has a message or turn about to start.'); break;
      case 'idle': out.push(' ', { b: plain(step.agent) }, ' has it, with no turn running and no wait set',
        step.endedAt !== null ? `; its last turn ended ${agoText(step.endedAt, now)}.` : '.'); break;
      case 'retired': out.push(' ', { b: plain(step.agent) }, ' has been retired while still holding it, so nobody is on it.'); break;
      case 'ended': out.push(` That work ${step.state === 'closed' ? 'is done' : step.state === 'failed' ? 'failed' : step.state === 'iceboxed' ? 'is shelved' : 'has ended'}. The notice has not come.`); break;
      case 'nobody': out.push(' No agent has that work now.'); break;
      case 'loop': out.push(' It leads back to ', { b: plain(step.title) }, ', so each waits for the other and neither is running.'); break;
      case 'limit': out.push(' There is more, but a tap follows only so far.'); break;
      case 'unreadable': if (step.what === 'notice') out.push(' Tightbeam does not record who will send it.');
        else if (step.what !== 'time') out.push(' What comes next could not be read.'); break;
      case 'wait': out.push(' ', { b: plain(step.agent) }, step.tied ? ' is waiting in turn.' : ' has it, with no turn running and no wait tied to it.'); break;
    }
  }
  return out;
}

/** What a wait is for, in words. */
function awaited(step: Extract<ChainStep, { kind: 'wait' }>): Text {
  switch (step.target.kind) {
    case 'item': return ['A notice about ', { b: plain(step.target.title) }, '.'];
    case 'notice': return ['A notice named ', { b: plain(step.target.name) },
      ...(step.target.scope ? [` (${plain(step.target.scope)})`] : []), '.'];
    case 'agent': return [{ b: plain(step.target.agent) }, '’s answer.'];
    case 'time': return [step.recurring ? 'A recurring schedule.' : 'A timer.'];
  }
}

function times(step: Extract<ChainStep, { kind: 'wait' }>, now: number): string {
  const since = step.since !== null ? ` Since ${clockText(step.since, now)}.` : '';
  if (step.until === null) return since;
  const label = step.target.kind === 'time' ? (step.until > now ? 'Next check' : 'Scheduled check') : 'At the latest';
  return `${since} ${label} ${clockText(step.until, now)}, ${untilText(step.until, now)}.`;
}

interface Fact { readonly label: string; readonly body: ReactNode }

/** The readout's two labelled lines for a symbol, from what was read of it. */
function factsFor(node: ChainNode, graph: ChainGraph, words: ChainWords, now: number): readonly Fact[] {
  const name = words.name(node);
  const [first, ...rest] = node.steps;
  if (node.kind === 'event') {
    const owner = graph.nodes.get(node.parent!)!;
    const waiter = words.name(owner);
    if (node.event === 'you' && node.question) {
      const { question } = node;
      return [
        { label: 'Question', body: <>{formatVisibleIds(stripProvenanceMarkup(question.question))}
          {question.options.length > 0 && <ul>{question.options.map(option => <li key={option}>{plain(option)}</li>)}</ul>}</> },
        { label: 'Unblocks', body: <><b>{plain(question.asker)}</b>{question.raisedAt !== null ? `, who asked at ${clockText(question.raisedAt, now)}` : ', who asked it'}.
          {question.deadlineAt !== null && ` Answer by ${clockText(question.deadlineAt, now)}, ${untilText(question.deadlineAt, now)}.`}</> },
      ];
    }
    if (first?.kind !== 'wait') return [];
    const reason = first.reason ? ` ${sentence(first.reason)}` : '';
    if (node.event === 'timer') {
      return [
        { label: 'Event', body: <>{first.recurring ? 'A recurring schedule' : 'A one-time timer'}{first.since !== null && `, set at ${clockText(first.since, now)}`}.{reason}
          {first.setByOther && ' Someone else set this reminder.'}</> },
        { label: 'Wakes', body: <><b>{waiter}{first.until !== null && ` at ${clockText(first.until, now)}`}</b>{first.until !== null && `, ${untilText(first.until, now)}`}.</> },
      ];
    }
    return [
      { label: 'Event', body: <>{rich(awaited(first))}{rich(after(rest, now))}{reason}</> },
      { label: node.event === 'answer' ? 'Unblocks' : 'Wakes', body: <><b>{waiter}</b>{first.since !== null && `, waiting since ${clockText(first.since, now)}`}.
        {first.until !== null && ` At the latest ${clockText(first.until, now)}, ${untilText(first.until, now)}.`}
        {first.setByOther && ' Someone else set this reminder.'}</> },
    ];
  }

  const subject = words.subject(node);
  const work = subject ? <b>{subject}</b> : 'this work';
  const below = node.children.map(id => graph.nodes.get(id)!).filter(child => child.kind === 'agent' && child.state !== 'done');
  if (node.state === 'done') {
    // How it ended is the record of the card that closed last, so that card is the one named.
    const last = lastClosed(node.cards);
    const closed = last.closedAt ?? 0;
    const work = last.subject ? <b>{plain(last.subject)}</b> : 'this work';
    if (node.outcome === 'completed') {
      return [
        { label: 'Did', body: <>Finished {work}.</> },
        { label: 'Waiting on', body: <>Nothing. {closed ? `The assignment closed at ${clockText(closed, now)}.` : 'Its assignment is closed.'}</> },
      ];
    }
    // A card that closed any other way is not finished work.
    const when = closed ? ` at ${clockText(closed, now)}` : '';
    return [
      { label: 'Ended', body: node.outcome === 'revoked' ? <>The assignment for {work} was revoked{when}. It is not recorded as finished.</>
        : node.outcome === 'surrendered' ? <>{name} gave up the assignment for {work}{when}. It is not recorded as finished.</>
          : <>The assignment for {work} closed{when}. How it ended is not recorded here.</> },
      { label: 'Waiting on', body: 'Nothing. Its assignment is closed.' },
    ];
  }
  if (graph.closed) {
    // Nothing is read of what an agent is doing once the work item is no longer open.
    return [
      { label: 'Holds', body: <>{work}, still recorded as an open assignment.</> },
      { label: 'Doing', body: 'Not read: this work item is no longer open.' },
    ];
  }
  let doing: ReactNode;
  let waiting: ReactNode;
  switch (first?.kind) {
    case 'running':
      doing = first.tied ? <>Running a turn on {work} now{first.since !== null && `, started at ${clockText(first.since, now)}`}.</>
        : 'Running a turn now. It is not tied to this work, so it may be about something else.';
      waiting = 'Nothing. A turn is running.';
      break;
    case 'queued':
      doing = <>Has a message or turn about to start{subject && <> on {work}</>}.</>;
      waiting = 'Nothing. A turn is about to start.';
      break;
    case 'wait': {
      doing = <>Holding {work}. No turn is running.</>;
      const named = node.waitsOn ? graph.nodes.get(node.waitsOn) : undefined;
      waiting = <>{named ? <><b>{words.name(named)}</b> to finish{words.subject(named) && <> <b>{words.subject(named)}</b></>}.</> : rich(awaited(first))}
        {times(first, now)}{first.reason && ` ${sentence(first.reason)}`}
        {!first.tied && ' The agent did not tie this wait to this work item. It may be for other work it has.'}
        {first.setByOther && ' Someone else set this reminder.'}{!named && !first.tied && rich(after(rest, now))}</>;
      break;
    }
    case 'idle':
      doing = <><b>Nothing right now.</b> {name} still holds {work}, but no turn is running.</>;
      waiting = below.length
        ? <>{rich(joinNames(below.map(words.name)))}, whose open {below.length === 1 ? 'assignment is' : 'assignments are'} under it. It has set no wait of its own.
          {first.endedAt !== null && ` Its last turn ended ${agoText(first.endedAt, now)}.`}</>
        : <><b>No wait is set</b>, so nothing is moving.{first.endedAt !== null && ` Its last turn ended ${agoText(first.endedAt, now)}.`}</>;
      break;
    case 'retired':
      doing = 'This agent has been retired while still holding the work, so nobody is on it.';
      waiting = 'Nothing.';
      break;
    case 'limit':
      doing = 'There is more, but a tap follows only so far.';
      waiting = 'Not read.';
      break;
    default:
      doing = node.cards.some(card => card.open) ? <>Holds {work}. What it is doing could not be read.</>
        : <>{name} holds no assignment on this work item, so what it is doing is not read here.</>;
      waiting = below.length
        ? <>{rich(joinNames(below.map(words.name)))}, whose open {below.length === 1 ? 'assignment is' : 'assignments are'} under it.</>
        : 'Not read.';
  }
  return [{ label: 'Doing', body: doing }, { label: 'Waiting on', body: waiting }];
}

/** The critical path in sentences: who depends on whom, down to where the work stops. */
function traceText(graph: ChainGraph, words: ChainWords, now: number): Text {
  const out: (string | { b: string })[] = [];
  const nodes = graph.path.map(id => graph.nodes.get(id)!);
  nodes.forEach((node, at) => {
    const next = nodes[at + 1];
    const name = { b: words.name(node) };
    if (out.length) out.push(' ');
    if (next?.kind === 'agent') out.push(name, next.review ? ' needs ' : ' depends on ', { b: words.name(next) }, next.review ? '’s review.' : '.');
    else if (next) {
      const [wait] = next.steps;
      if (next.event === 'you') out.push(name, ' needs your answer.');
      else if (wait?.kind !== 'wait') out.push(name, ' is waiting.');
      else if (wait.target.kind === 'time') out.push(name, ' resumes when its timer fires', wait.until !== null ? ` at ${clockText(wait.until, now)}.` : '.');
      else if (wait.target.kind === 'agent') out.push(name, ' waits for ', { b: plain(wait.target.agent) }, '’s answer.');
      else if (wait.target.kind === 'item') out.push(name, ' waits for a notice about ', { b: plain(wait.target.title) }, '.');
      else out.push(name, ' waits for a notice named ', { b: plain(wait.target.name) }, '.');
    } else if (node.kind === 'agent') {
      const [first] = node.steps;
      out.push(name, first?.kind === 'running' ? ' is running a turn now.' : first?.kind === 'queued' ? ' has a turn about to start.'
        : first?.kind === 'idle' ? ' has no turn running and no wait set.' : first?.kind === 'retired' ? ' has been retired while holding the work.'
          : first?.kind === 'wait' ? (first.tied ? ' is waiting.' : ' has no turn running and no wait tied to this work.')
            : ': what it is doing was not read.');
    }
  });
  return out;
}

/** The one line under the title: where the work stands, from its records. */
function summaryLine({ status, shown, stateWords, item, views, graph, words, data, ending, now, evidencePast }: {
  readonly status: WorkItemViewProps['status']; readonly shown: WorkItemPillState; readonly stateWords: string;
  readonly evidencePast: boolean;
  readonly item?: WorkItemSummary; readonly views: readonly PlanStepView[]; readonly graph: ChainGraph; readonly words: ChainWords;
  readonly data?: WorkItemSheetData; readonly ending?: string | false; readonly now: number;
}): { readonly lead: string; readonly rest?: string } {
  if (status === 'gone') return { lead: 'This work item is no longer available.' };
  const sealed = views.filter(view => view.mark === 'sealed').length;
  if (item && item.state !== 'open') {
    if (shown === 'failed') return { lead: 'Failed.', rest: item.failReason ? sentence(item.failReason) : 'Ended without being done.' };
    if (shown === 'done' && views.length) {
      // A count that rests on evidence is no more current than the evidence.
      const past = evidencePast && views.some(view => view.mark === 'sealed' && view.witness) ? ', as last read' : '';
      return sealed === views.length ? { lead: `${views.length === 1 ? 'The one step was' : `All ${views.length} steps were`} independently confirmed${past}.`, rest: stateWords + '.' }
        : { lead: `${stateWords}.`, rest: `${sealed} of ${views.length} steps ${sealed === 1 ? 'was' : 'were'} independently confirmed${past}.` };
    }
    return { lead: `${stateWords}.`, ...(ending && ending !== `${stateWords}.` ? { rest: ending } : {}) };
  }
  const questions = data?.questions ?? [];
  if (shown === 'you' && questions.length) {
    return { lead: questions.length === 1 ? 'A question is waiting on you.' : `${questions.length} questions are waiting on you.`,
      rest: clip(plain(questions[0].question), 180) };
  }
  const failed = views.find(view => view.failure !== null);
  if (failed) return { lead: 'A step failed.', rest: `${plain(failed.step.title)}: ${sentence(failed.failure!)}` };
  if (status !== 'ready' || !data) return { lead: `${stateWords}.`, ...(ending ? { rest: ending } : {}) };
  const agents = graph.order.map(id => graph.nodes.get(id)!).filter(node => node.kind === 'agent');
  const working = agents.filter(node => node.state === 'working');
  const current = views.filter(view => view.current);
  const at = current.length ? ` The plan is at “${current.map(view => plain(view.step.title)).join('” and “')}”.` : '';
  if (working.length) {
    return { lead: working.length === 1 ? `${words.name(working[0])} is working now.` : `${working.length} agents are working now.`,
      rest: at.trim() || undefined };
  }
  if (graph.path.length) {
    const stuck = graph.nodes.get(graph.path[graph.path.length - 1])!;
    const idle = stuck.kind === 'agent' && stuck.state === 'idle';
    return { lead: idle ? 'Nothing is moving.' : `${stateWords}.`, rest: flat(traceText(graph, words, now)) };
  }
  return { lead: `${stateWords}.`, ...(ending ? { rest: ending } : at ? { rest: at.trim() } : {}) };
}

/** What happened, in a sentence, for the record's latest activity. */
function activityText(event: WorkItemActivityEvent, cards: readonly WorkItemCard[], names: AgentNames, now: number): string {
  const card = cards.find(row => row.id === event.assignmentId);
  const who = (card?.holderKey && names.get(card.holderKey) && plain(names.get(card.holderKey)!)) || 'An agent';
  switch (event.type) {
    case 'turn_start': return `${who} started a turn.`;
    case 'turn_end': return `${who}’s turn ended.`;
    case 'attest':
      if (event.kind === 'progress') return `${who} recorded progress.`;
      if (event.kind === 'verdict') return `${who} filed a verdict${event.verdict ? `: ${plain(event.verdict)}` : ''}.`;
      if (event.kind === 'completion') return `${who} recorded completion${card?.subject ? ` of ${plain(card.subject)}` : ''}.`;
      if (event.kind === 'cannot-proceed') return `${who} recorded that it cannot proceed.`;
      return `${who} recorded ${event.kind ? plain(event.kind) : 'an attest'}.`;
    case 'wake_scheduled': return `A wake was set${card ? ` for ${who}` : ''}${event.dueAt != null ? `, due ${clockText(event.dueAt, now)}` : ''}.`;
    case 'wake_fired': return card ? `${who}’s wake fired.` : 'A wake fired.';
    case 'wake_canceled': return card ? `${who}’s wake was canceled.` : 'A wake was canceled.';
  }
}

type RecordRead = { readonly record?: WorkItemRecord | null; readonly activity?: readonly WorkItemActivityEvent[] | null };

/** The drawing: unfilled circles for agents, diamonds for events, 1px routes through symbol centres. */
function ChainDiagram({ graph, layout, captions, glyphs, words, lit, active, primary, tracing, onPick }: {
  readonly graph: ChainGraph; readonly layout: ChainLayout; readonly captions: ReadonlyMap<string, readonly string[]>; readonly glyphs: ReadonlyMap<string, Glyph>; readonly words: ChainWords;
  readonly lit: readonly string[]; readonly active: ReadonlySet<string>; readonly primary: string | null; readonly tracing: boolean;
  readonly onPick: (id: string) => void;
}) {
  const { width, height, r, compact, at, top, bottom, forks } = layout;
  const cross = (x: number, y: number) => <path key={`${x} ${y}`} className="tb-chat-wi-register" d={`M${x - 4} ${y}h8m-4 -4v8`} />;
  const { nameSize: font, statusSize: sub } = layout;
  const second = layout.tall ? font + 2 : 0;
  const hit = Math.min(72, layout.captionWidth / 2);
  const links: ReactNode[] = [];
  for (const id of graph.order) {
    const node = graph.nodes.get(id)!;
    if (!node.children.length) continue;
    const from = at.get(id)!;
    const fork = forks.get(id);
    const below = graph.edges.filter(edge => edge.from === id);
    if (fork !== undefined) {
      links.push(<g key={`fork ${id}`} data-lit={below.some(edge => active.has(edge.from) && active.has(edge.to)) || undefined}>
        <path className="tb-chat-wi-wire" d={`M${from.x + r} ${from.y}H${fork}`} strokeDasharray={below.every(edge => edge.resolved) ? '4 4' : undefined} />
        <circle className="tb-chat-wi-junction" cx={fork} cy={from.y} r="2.6" />
      </g>);
    }
    for (const edge of below) {
      const child = graph.nodes.get(edge.to)!;
      const to = at.get(edge.to)!;
      const end = to.x - r - (child.kind === 'event' ? 4 : 0) - 3;
      links.push(<g key={`link ${edge.to}`} data-link={edge.to} data-lit={(active.has(edge.from) && active.has(edge.to)) || undefined}>
        <title>{`${words.name(node)} ${edge.outcome === 'completed' ? 'worked with' : edge.outcome ? 'no longer depends on'
          : edge.resolved ? 'depended on' : child.kind === 'event' ? 'waits for' : 'depends on'} ${words.name(child)}`}</title>
        <path className="tb-chat-wi-wire" strokeDasharray={edge.resolved ? '4 4' : undefined}
          d={`M${fork ?? from.x + r} ${from.y}${from.y === to.y ? '' : `V${to.y}`}H${end - 6}`} />
        <path className="tb-chat-wi-tip" d={`M${end} ${to.y}l-8 -3.3 1.5 3.3 -1.5 3.3Z`} />
      </g>);
    }
  }
  return <svg className="tb-chat-wi-map" viewBox={`0 0 ${width} ${height}`} width={width} height={height} textAnchor="middle" role="group"
    aria-label="Agent dependencies. Select a symbol to read that agent below.">
    <g aria-hidden="true">{[...new Set([top, bottom])].flatMap(y => [cross(5.5, y), cross(width - 5.5, y)])}</g>
    {links}
    {graph.order.map(id => {
      const node = graph.nodes.get(id)!;
      const { x, y } = at.get(id)!;
      const hot = lit.includes(id) && (!tracing || active.has(id));
      const event = node.kind === 'event';
      const edge = event ? r + 4 : r, cue = edge + 5, arm = compact ? 6 : 8;
      const size = event ? r * 1.04 : r * 1.26;
      const name = words.name(node), status = words.status(node, false);
      const label = [name, words.role(node), words.status(node, true)].filter(Boolean).join(' · ');
      const baseline = r + (compact ? 20 : 23);
      const glyph = glyphs.get(id);
      const lines = captions.get(id) ?? [name];
      const pick = (action: KeyboardEvent<SVGGElement>) => {
        if (action.key !== 'Enter' && action.key !== ' ') return;
        action.preventDefault();
        onPick(id);
      };
      return <g key={id} className="tb-chat-wi-node" data-node={id} data-kind={node.kind} data-tone={toneOf(node)}
        data-outcome={node.outcome}
        data-linked={hot || undefined} data-primary={(primary === id && hot) || undefined}
        data-off-path={(tracing && !active.has(id)) || undefined} transform={`translate(${x} ${y})`} tabIndex={0} role="button"
        aria-pressed={hot} aria-label={label} onClick={() => onPick(id)} onKeyDown={pick}>
        <title>{label}</title>
        <rect className="tb-chat-wi-hit" x={-hit} y={-r - 7} width={hit * 2} height={r * 2 + 48 + second} />
        {node.owner && <text className="tb-chat-wi-reference" fontSize={compact ? 10.5 : 11.5} y={-r - 14}>OWNER</text>}
        {event ? <path className="tb-chat-wi-ring" d={`M0 ${-edge} L${edge} 0 0 ${edge} ${-edge} 0Z`} />
          : <><circle className="tb-chat-wi-ring" r={r} /><path className="tb-chat-wi-sight" d={`M0 ${-r - 3}v6M0 ${r - 3}v6`} /></>}
        {[-1, 1].flatMap(sx => [-1, 1].map(sy => <path key={`${sx} ${sy}`} className="tb-chat-wi-bracket" transform={`scale(${sx} ${sy})`}
          d={`M${cue - arm} ${cue}H${cue}v-${arm}`} />))}
        {glyph && <g data-ink={glyph.ink} fill="currentColor" transform={`scale(${size / 24}) translate(-12 -12)`}>{glyph.shape}</g>}
        {lines.map((line, row) => <text key={row} className="tb-chat-wi-name" y={baseline + row * (font + 2)} fontSize={font}>{line}</text>)}
        {status && <text className="tb-chat-wi-status" y={baseline + (lines.length - 1) * (font + 2) + (compact ? 15 : 17)} fontSize={sub}>{clip(status, layout.statusChars)}</text>}
      </g>;
    })}
  </svg>;
}

/**
 * One work item in two parts. The top is the item: its status, title, where it stands, its
 * record and its plan steps. The bottom is its agent chain: the drawing of who depends on
 * whom, with the selected agent's readout hanging under the symbol it describes. Selecting a
 * step lights the agents recorded with it; selecting an agent marks its steps.
 */
export function WorkItemView({ id, titleId, item, plan, shown, stateWords, stateIcon, status, data, ending, names, now, transport,
  focusStep, evidencePast = false, evidenceReread = true, idControl, fullId, idNotice, onInsert, onRetry, onClose, fullScreen, agentChat, followAgent, onWebLinkClick }: WorkItemViewProps) {
  const root = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const diagram = useRef<HTMLDivElement>(null);
  const plate = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState(0);
  const [drift, setDrift] = useState(0);
  const [recordOpen, setRecordOpen] = useState(false);
  const [recordRead, setRecordRead] = useState<RecordRead>({});
  /** The open step's entries, for the item and reader they were read for: none while they are read, a null page when they could not be. */
  const [receiptRead, setReceipts] = useState<{ readonly item: string; readonly from: unknown; readonly step: string; readonly page: WorkItemWitnessPage | null;
    /** Read before changes may have gone unheard, and not read again since. */
    readonly past?: boolean }>();
  const receipts = receiptRead?.item === id && receiptRead.from === transport ? receiptRead : undefined;
  const [chosenNode, setChosenNode] = useState<string | null>(null);
  const [chosenStep, setChosenStep] = useState<string | null>(focusStep ?? null);
  const [tracing, setTracing] = useState(false);
  const beforeTrace = useRef<{ readonly node: string | null; readonly step: string | null }>(undefined);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set());
  const [said, setSaid] = useState<ReadonlyMap<string, AgentLastMessage | null>>(() => new Map());
  const reveal = useRef<string>(undefined);
  const closeButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { closeButton.current?.focus({ preventScroll: true }); }, []);

  const views = useMemo(() => plan ? planStepViews(plan) : [], [plan]);
  const rows = useMemo(() => planRows(views, unfolded), [views, unfolded]);
  const graph = useMemo(() => buildChainGraph({ item: { state: (data?.item ?? item)?.state ?? 'open' }, cards: data?.cards ?? [],
    owner: data?.owner, groups: data?.groups ?? [], questions: data?.questions }), [data, item]);
  // Each step's agents, from the links the Gateway records with it.
  const links = useMemo(() => new Map(views.map(view => [view.step.id, stepLinks(view.step, graph)] as const)), [views, graph]);
  const { byNode: glyphs, bySession: signs } = useMemo(() => chainGlyphs(graph,
    [...links.values()].flatMap(agents => agents.filter(agent => !agent.nodes.length).map(agent => agent.sessionKey))), [graph, links]);
  const words = useChainWords(graph, names, now);
  // Names too long for their column take a second line, and every row makes room for it.
  const { layout, captions } = useMemo(() => {
    const flat = layoutChain(graph, space || 640);
    const captions = new Map(graph.order.map(id => [id, captionLines(words.name(graph.nodes.get(id)!), flat.nameChars)] as const));
    return { captions, layout: [...captions.values()].some(lines => lines.length > 1) ? layoutChain(graph, space || 640, true) : flat };
  }, [graph, space, words]);
  // The readout's symbol: the one the reader chose while it is still drawn, else where the work stops.
  const selected = tracing ? graph.focus : chosenNode && graph.nodes.has(chosenNode) ? chosenNode : graph.focus;
  const node = selected ? graph.nodes.get(selected) : undefined;
  const openStep = tracing ? null : chosenStep;
  const stepView = openStep ? views.find(view => view.step.id === openStep) : undefined;
  const lit = useMemo(() => [...new Set([...(stepView ? links.get(stepView.step.id)!.flatMap(agent => agent.nodes) : []), ...(selected ? [selected] : [])])],
    [stepView, links, selected]);
  const active = useMemo(() => tracing ? new Set(graph.path) : connectedNodes(graph, lit), [tracing, graph, lit]);
  const related = useMemo(() => new Set(!openStep && !tracing && selected ? agentSteps(plan, graph, selected) : []), [openStep, tracing, selected, plan, graph]);

  useLayoutEffect(() => {
    const box = diagram.current;
    if (!box) return;
    const measure = () => setSpace(box.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [graph.order.length > 0]);

  // Opened at a step: that step open and at the top, out of any fold that hides it.
  useEffect(() => {
    if (!focusStep || !views.some(view => view.step.id === focusStep)) return;
    const fold = foldHiding(planRows(views, unfolded), focusStep);
    if (fold) setUnfolded(previous => new Set([...previous, fold]));
    reveal.current = `focus ${focusStep}`;
    // Only the step named by this opening; later plan changes leave the reader where they are.
  }, [focusStep, views.length > 0]);

  // Keep what the reader just used in view, and its counterpart in the other part with it
  // when both fit: the step with its agents and readout, or the agent with its readout.
  useLayoutEffect(() => {
    const wanted = reveal.current;
    const box = scroller.current;
    if (!wanted || !box) return;
    const [kind, key] = [wanted.slice(0, wanted.indexOf(' ')), wanted.slice(wanted.indexOf(' ') + 1)];
    const anchor = kind === 'node' ? [...box.querySelectorAll<SVGElement>('[data-node]')].find(row => row.dataset.node === key)
      : [...box.querySelectorAll<HTMLElement>('[data-plan-step]')].find(row => row.dataset.planStep === key);
    if (!anchor) return;
    reveal.current = undefined;
    if (kind === 'focus') { anchor.scrollIntoView?.({ block: 'start' }); return; }
    const frame = box.getBoundingClientRect();
    const a = anchor.getBoundingClientRect();
    const symbol = (box.querySelector('[data-primary]') ?? anchor).getBoundingClientRect();
    const readout = plate.current?.getBoundingClientRect() ?? a;
    for (const [top, bottom] of [[Math.min(a.top, symbol.top, readout.top), Math.max(a.bottom, symbol.bottom, readout.bottom)],
      [Math.min(a.top, symbol.top), Math.max(a.bottom, symbol.bottom)], [a.top, a.bottom]]) {
      if (bottom - top > frame.height - 16) continue;
      const shift = bottom > frame.bottom - 8 ? bottom - frame.bottom + 8 : top < frame.top + 8 ? top - frame.top - 8 : 0;
      if (shift) box.scrollTop += shift;
      return;
    }
  });

  // The open step's exact review and earlier answers are read from the item's one scoped
  // collection: when the step opens, each time the item is read at a newer version, and once
  // the item has been read again after a lost connection. An answer read at an older version
  // than the one shown is dropped, and a read that fails says so rather than leave the last
  // answer standing. A Chat service without the read shows the step without them.
  const receiptStep = stepView?.witness && !('unavailable' in stepView.witness) ? stepView.step.id : undefined;
  const itemVersion = item?.rowVersion;
  useEffect(() => {
    const { readWitnesses } = transport;
    if (!receiptStep || !readWitnesses || evidencePast) return;
    const controller = new AbortController();
    const settle = (page: WorkItemWitnessPage | null) => {
      if (controller.signal.aborted) return;
      setReceipts(shown => shown?.item === id && shown.from === transport && shown.step === receiptStep && shown.page && page &&
        page.rowVersion < shown.page.rowVersion ? shown : { item: id, from: transport, step: receiptStep, page });
    };
    // A Gateway without the collection has no receipts to show; the step then reads from the item alone, with no note.
    readWitnesses(id, receiptStep, controller.signal).then(page => {
      if (page) settle(page); else if (!controller.signal.aborted) setReceipts(undefined);
    }, () => settle(null));
    return () => controller.abort();
  }, [id, receiptStep, itemVersion, evidencePast, transport]);

  // The item being read again after a gap says nothing of receipts read before it: they stay
  // marked as last read until their own read answers.
  useEffect(() => {
    if (evidencePast) setReceipts(shown => shown && shown.page && !shown.past ? { ...shown, past: true } : shown);
  }, [evidencePast]);
  const receiptsPast = receipts?.past === true && !evidencePast;

  // A review is named by whoever gave the verdict, as the receipt records it: never by whoever
  // holds the review's assignment now. That agent may hold none of the item's cards, so its
  // name is read here, once, for as long as the view is open.
  const reviewers = [...new Set(receipts?.page?.entries.flatMap(row => 'unavailable' in row ? [] : row.observation?.review?.by?.sessionKey ?? []) ?? [])]
    .filter(key => !names.get(key)).join('\n');
  const [, setNamed] = useState(0);
  const namesAsked = useRef(new Set<string>());
  const naming = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const lifetime = new AbortController();
    naming.current = lifetime;
    return () => { lifetime.abort(); namesAsked.current.clear(); };
  }, [names, transport]);
  useEffect(() => {
    const signal = naming.current?.signal;
    if (!signal || signal.aborted || !transport.readAgentName) return;
    for (const key of reviewers ? reviewers.split('\n') : []) {
      if (namesAsked.current.has(key)) continue;
      namesAsked.current.add(key);
      transport.readAgentName(key, signal).then(found => {
        if (found && !signal.aborted) { names.set(key, found); setNamed(value => value + 1); }
      }, () => { namesAsked.current.delete(key); });
    }
  }, [reviewers, names, transport]);

  // The record is read when the reader opens it, and again each time they do.
  useEffect(() => {
    if (!recordOpen) return;
    const controller = new AbortController();
    const settle = <T,>(read: Promise<T | undefined> | undefined, key: keyof RecordRead) => {
      if (!read) { setRecordRead(previous => ({ ...previous, [key]: null })); return; }
      read.then(row => { if (!controller.signal.aborted) setRecordRead(previous => ({ ...previous, [key]: row ?? null })); },
        () => { if (!controller.signal.aborted) setRecordRead(previous => ({ ...previous, [key]: previous[key] ?? null })); });
    };
    settle(transport.readRecord?.(id, controller.signal), 'record');
    settle(transport.readActivity?.(id, controller.signal), 'activity');
    return () => controller.abort();
  }, [recordOpen, id, transport]);

  // The selected agent's latest message is read when the agent is selected, and again each
  // time one of its turns ends while it stays selected. Nothing else is followed for it.
  const chatKey = node?.kind === 'agent' && !tracing ? node.sessionKey : undefined;
  useEffect(() => {
    const { readLastMessage } = transport;
    if (!chatKey || !readLastMessage) return;
    let reading: AbortController | undefined;
    const read = () => {
      reading?.abort();
      const controller = reading = new AbortController();
      readLastMessage(chatKey, controller.signal).then(message => {
        if (!controller.signal.aborted && message !== undefined) setSaid(previous => new Map(previous).set(chatKey, message));
      }, () => {});
    };
    read();
    const stop = followAgent?.(chatKey, read);
    return () => { stop?.(); reading?.abort(); };
  }, [chatKey, transport, followAgent]);

  // Escape closes the record, then the view. Tab stays in the visible surfaces.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        if (recordOpen) { event.preventDefault(); setRecordOpen(false); } else if (onClose) { event.preventDefault(); onClose(); }
        return;
      }
      if (event.key !== 'Tab' || !onClose || !root.current) return;
      const chat = root.current.closest('.tb-chat');
      const scopes = fullScreen ? [root.current]
        : [root.current, chat?.querySelector('.tb-chat-work-strip'), chat?.querySelector('.tb-chat-composer')];
      const stops = scopes.flatMap(scope => scope ? [...scope.querySelectorAll<HTMLElement | SVGElement>('button, a[href], input, select, textarea, [tabindex]')] : [])
        // Only what the keyboard can reach: not disabled, not taken out of the order, not hidden at this width.
        .filter(stop => stop.tabIndex >= 0 && !stop.matches(':disabled') && !stop.closest('[inert], [aria-hidden="true"], [hidden]') &&
          (typeof stop.checkVisibility !== 'function' || stop.checkVisibility({ visibilityProperty: true })));
      if (!stops.length) return;
      event.preventDefault();
      const step = event.shiftKey ? -1 : 1;
      let index = stops.indexOf(document.activeElement as HTMLElement);
      if (index < 0 && step < 0) index = 0;
      // A stop that will not take focus, as one hidden where the browser cannot say so, is passed over.
      for (let tries = 0; tries < stops.length; tries += 1) {
        index = (index + step + stops.length) % stops.length;
        stops[index].focus();
        if (document.activeElement === stops[index]) break;
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, recordOpen, fullScreen]);

  // The chosen symbol stays in sight when the drawing is wider than its room.
  useLayoutEffect(() => {
    const box = diagram.current;
    const spot = selected ? layout.at.get(selected) : undefined;
    if (!box || !spot || box.scrollWidth <= box.clientWidth) return;
    const reach = layout.captionWidth / 2 + 6;
    if (spot.x - reach < box.scrollLeft) box.scrollLeft = Math.max(0, spot.x - reach);
    else if (spot.x + reach > box.scrollLeft + box.clientWidth) box.scrollLeft = spot.x + reach - box.clientWidth;
  }, [selected, layout]);

  const pickAgent = useCallback((picked: string) => {
    setTracing(false);
    setChosenStep(null);
    setChosenNode(picked);
    reveal.current = `node ${picked}`;
  }, []);
  const pickStep = (view: PlanStepView) => {
    const stepId = view.step.id;
    setTracing(false);
    if (openStep === stepId) { setChosenStep(null); return; }
    setChosenStep(stepId);
    // The step's agents light up; the readout takes the primary one, the first recorded with a symbol here.
    const [primary] = links.get(stepId)!.flatMap(agent => agent.nodes);
    if (primary) setChosenNode(primary);
    reveal.current = `step ${stepId}`;
  };
  const toggleTrace = () => {
    if (!tracing) beforeTrace.current = { node: chosenNode, step: chosenStep };
    else if (beforeTrace.current) { setChosenNode(beforeTrace.current.node); setChosenStep(beforeTrace.current.step); }
    setTracing(!tracing);
    if (graph.focus) reveal.current = `node ${graph.focus}`;
  };

  const name = (key: string) => { const known = names.get(key); return known ? plain(known) : undefined; };
  const planBy = !plan ? '' : plan.updatedByYou ? 'You' : plan.updatedBySession ? name(plan.updatedBySession) ?? 'The agent'
    : plan.updatedByPerson ? 'Someone' : 'The agent';
  /** A step's agents as its row shows them: each one drawn in the chain, and any other whose name could be read. */
  const rowAgents = (view: PlanStepView) => links.get(view.step.id)!.flatMap(agent => {
    const [first] = agent.nodes;
    const label = first ? words.name(graph.nodes.get(first)!) : name(agent.sessionKey);
    const glyph = first ? glyphs.get(first) : signs.get(agent.sessionKey);
    return label && glyph ? [{ key: agent.sessionKey, label, glyph }] : [];
  });
  /** One thing the step asks evidence for: what the Gateway has, when it saw it, and whether its receipt may be opened. */
  const resultLine = (row: WorkItemWitnessResult, receipt?: WorkItemWitnessEntry) => {
    const when = row.asOf === null ? '' : `${row.mode === 'current' && row.authority !== 'review' && row.authority !== 'decision' ? ' as of ' : ' at '}${clockText(row.asOf, now)}`;
    // The scoped read decides what the result left open; the result's own word stands until then.
    const detail = receipt ? reviewLine(receipt).trim() : '';
    const reason = witnessReasonWords(row);
    const access = detail ? '' : witnessAccessWords(row);
    return <span key={row.id} className="tb-chat-wi-result" data-state={row.state}>{witnessResultWords(row)}{when}.{reason && ` ${reason}`}{access && ` ${access}`}
      {detail && <span className="tb-chat-wi-receipt" data-past={receiptsPast || undefined}> {detail}</span>}</span>;
  };
  /** The verdict behind an entry, where the reader may see it: who gave it, on which exact revisions. */
  const reviewLine = (row: WorkItemWitnessEntry) => {
    const review = row.observation?.review;
    // Nothing has decided an answer that is still waiting, so there is no receipt to call unavailable.
    if (!review) return row.observation?.access === 'withheld' ? ' Receipt restricted.'
      : row.observation?.access === 'unavailable' && row.state !== 'awaiting' ? ' Receipt unavailable.' : '';
    const by = review.by;
    // The Gateway says whether the reviewer is the reader or someone else only where it knows.
    const who = !by ? 'A reviewer' : by.relation === 'you' ? 'You' : (by.sessionKey && name(by.sessionKey)) ||
      (by.kind === 'agent' ? (by.relation ? 'Another agent' : 'An agent') : by.kind === 'human' ? (by.relation ? 'Another person' : 'A person') : 'An automated check');
    return ` ${who} ${reviewVerdictWords(review.verdict, flat(joinNames(review.commits.map(commitWords))))}.`;
  };
  /** One answer that stood before the current one, dated where the reader may see what decided it. */
  const earlierLine = (witness: WorkItemStepWitness) => (row: WorkItemWitnessEntry, at: number) => {
    const when = row.observation?.review ? ` at ${clockText(row.observation.review.at, now)}` : '';
    // The kind of source is what a visible block shows, or what the step records for the same thing it asks for.
    // Where neither says, the words name no kind: a review the reader may not see is never called a measurement.
    const authority = row.observation?.review || row.declaration.review ? 'review' as const
      : witness.results.find(result => result.id === row.expectationId)?.authority;
    return <span key={at} className="tb-chat-wi-result" data-earlier>{witnessResultWords({ state: row.state, authority })}{when}.{reviewLine(row)}</span>;
  };
  /** The open step's entries from the scoped collection: the review behind each result, then what stood before. */
  const receiptLines = (stepId: string, witness: WorkItemStepWitness): ReactNode => {
    if (!transport.readWitnesses || receipts?.step !== stepId) return null;
    if (receipts.page === null) return <span className="tb-chat-wi-result-note">The receipts for this step could not be read.</span>;
    const entries = receipts.page.entries.filter((row): row is WorkItemWitnessEntry => !('unavailable' in row) && row.stepId === stepId &&
      row.incarnation === witness.incarnation);
    const unread = receipts.page.entries.length - entries.length;
    const earlier = entries.filter(row => !row.current);
    return <>
      {earlier.length > 0 && <span className="tb-chat-wi-earlier" data-past={receiptsPast || undefined}><span className="tb-chat-wi-side-name">Earlier</span>{earlier.map(earlierLine(witness))}</span>}
      {unread > 0 && <span className="tb-chat-wi-result-note">{unread === 1 ? 'One receipt' : `${unread} receipts`} could not be read by this version of Chat.</span>}
      {receipts.page.hasOlder && <span className="tb-chat-wi-result-note">Older receipts are not shown.</span>}
      {receiptsPast && <span className="tb-chat-wi-result-note">Receipts as last read. They are being read again.</span>}
    </>;
  };
  /** The entry that stands now for one result, when it has been read for this step. */
  const currentEntry = (stepId: string, witness: WorkItemStepWitness, result: WorkItemWitnessResult) =>
    receipts?.step === stepId ? receipts.page?.entries.find((row): row is WorkItemWitnessEntry => !('unavailable' in row) && row.current &&
      row.stepId === stepId && row.incarnation === witness.incarnation && row.expectationId === result.id &&
      row.generation === result.generation && row.bindingVersion === result.bindingVersion && row.state === result.state) : undefined;
  /** A step that asks for evidence: what was reported, and beside it what the Gateway holds, each in its own words. */
  const explainWitnessed = (view: PlanStepView, witness: NonNullable<PlanStepView['witness']>): ReactNode => {
    const { step } = view;
    const read = 'unavailable' in witness ? undefined : witness;
    const by = read && reporter(read);
    const when = read && read.reportedAt !== null ? ` at ${clockText(read.reportedAt, now)}` : '';
    const agents = rowAgents(view).map(agent => agent.label);
    const recorded = agents.length ? ` Recorded with ${flat(joinNames(agents))}.` : '';
    const marked = (as: string) => `${by ? `${by} marked this step ${as}` : `This step was marked ${as}`}${when}.${recorded}`;
    const claimed = view.failure !== null ? marked('failed') : step.status === 'done' ? marked('done')
      : `${view.current ? 'This step is in progress.' : 'Not started.'}${recorded}`;
    return <span className="tb-chat-wi-explain" data-sides>
      <span className="tb-chat-wi-side"><span className="tb-chat-wi-side-name">Claimed</span>{claimed}</span>
      <span className="tb-chat-wi-side" data-past={evidencePast || undefined}><span className="tb-chat-wi-side-name">Witnessed</span>
        {!read ? <span className="tb-chat-wi-result" data-state="unavailable">Evidence unavailable. This version of Chat cannot read the evidence the Gateway sent for this step, so it shows none of it.</span>
          : read.results.length ? read.results.map(row => resultLine(row, currentEntry(step.id, read, row)))
            : <span className="tb-chat-wi-result" data-state={read.state}>{witnessWords(read)}.</span>}
        {read && receiptLines(step.id, read)}
        {evidencePast && <span className="tb-chat-wi-result-note">{evidenceReread ? 'As last read. It is being read again.' : 'As last read. Open this item again to read it now.'}</span>}
      </span>
    </span>;
  };
  const explain = (view: PlanStepView): ReactNode => {
    const { step } = view;
    if (view.witness) return explainWitnessed(view, view.witness);
    // Who edited the step is the record of an edit. Only an agent recorded with the step is said to be on it.
    const edited = step.updatedByYou || step.updatedBySession !== null || step.updatedByPerson;
    const by = step.updatedByYou ? 'You' : step.updatedBySession ? name(step.updatedBySession) ?? 'The agent' : step.updatedByPerson ? 'Someone' : planBy;
    const when = step.updatedAt === null ? '' : ` at ${clockText(step.updatedAt, now)}`;
    const agents = rowAgents(view).map(agent => agent.label);
    const who = flat(joinNames(agents));
    const says = view.failure !== null ? `${by} marked this step failed${when}.${agents.length ? ` Recorded with ${who}.` : ''}`
      : step.status === 'done' ? `${by} marked this step done${when}.${view.confirmations.length ? '' : ' Nobody else has confirmed it.'}${agents.length ? ` Recorded with ${who}.` : ''}`
        : view.current ? `${agents.length ? `${who} ${agents.length === 1 ? 'is' : 'are'} recorded on this step, which is in progress.` : 'This step is in progress.'}${
          edited ? ` ${by} last updated it${when}.` : ''}`
          : `Not started.${agents.length ? ` Recorded with ${who}.` : ''}`;
    return <span className="tb-chat-wi-explain">{says}
      {view.confirmations.map((row, at) => {
        const who = confirmer(row, name);
        return <span key={at} className="tb-chat-wi-source">{who ? `Confirmed by ${who}` : 'Confirmed'}{row.at !== null && ` at ${clockText(row.at, now)}`}.
          {row.summary && <span className="tb-chat-wi-source-note">{plain(row.summary)}</span>}</span>;
      })}
    </span>;
  };
  const stepRow = (view: PlanStepView, inRun: boolean) => {
    const expanded = openStep === view.step.id;
    const mark: StepMark = view.failure !== null ? 'failed' : view.mark;
    const agents = rowAgents(view);
    const { witness } = view;
    // What the report says and what the evidence says, each in its own words, so neither stands for the other.
    const evidence = witness && `${witnessWords(witness)}${evidencePast ? ', as last read' : ''}`;
    const evidenceState = !witness ? undefined : 'unavailable' in witness ? 'unavailable' : witness.state;
    return <li key={view.step.id} className="tb-chat-wi-step" data-plan-step={view.step.id} data-mark={mark}
      data-current={view.current || undefined} data-failed={view.failure !== null || undefined} data-run={inRun || undefined}
      data-selected={expanded || undefined} data-related={(!expanded && related.has(view.step.id)) || undefined}
      data-evidence={evidenceState} data-evidence-past={(witness && evidencePast) || undefined}>
      <button type="button" aria-expanded={expanded} onClick={() => pickStep(view)}>
        <Marker mark={mark} words={evidence && `${MARK_WORDS[mark === 'sealed' ? 'done' : mark]}. ${evidence}`} />
        <span className="tb-chat-wi-step-title">{plain(view.step.title) || 'Untitled step'}</span>
        {agents.length > 0 && <span className="tb-chat-wi-sub" title={flat(joinNames(agents.map(agent => agent.label)))}>
          <span className="tb-chat-wi-inline-agents" role="img" aria-label={flat(joinNames(agents.map(agent => agent.label)))}>
            {agents.map(agent => <GlyphMark key={agent.key} glyph={agent.glyph} />)}</span>
          <span className="tb-chat-wi-names" aria-hidden="true">{agents.map(agent => agent.label).join(' & ')}</span>
        </span>}
        {view.current && <span className="tb-chat-wi-badge">Now</span>}
        {view.failure !== null && <span className="tb-chat-wi-failure">{plain(view.failure)}</span>}
        {evidence && <span className="tb-chat-wi-evidence" data-state={evidenceState}>{evidence}</span>}
        {expanded && explain(view)}
      </button>
    </li>;
  };

  const summary = summaryLine({ status, shown, stateWords, item, views, graph, words, data, ending, now, evidencePast });
  const title = item ? plain(item.title) : 'Work item';
  const owner = graph.roots.map(rootId => graph.nodes.get(rootId)!).find(row => row.owner);
  const facts = node && !tracing ? factsFor(node, graph, words, now) : [];
  const link = chatKey && agentChat ? agentChat(chatKey) : undefined;
  const lastSaid = chatKey ? said.get(chatKey) : undefined;
  const nodeName = node ? words.name(node) : '';
  const openChat = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (link?.here && onClose) { event.preventDefault(); onClose(); return; }
    // A tuner link is an ordinary navigation, which the host catches.
    if (/^https?:/i.test(event.currentTarget.href) && onWebLinkClick?.(new URL(event.currentTarget.href))) event.preventDefault();
  };
  const at = selected ? layout.at.get(selected) : undefined;
  const pointer = at ? Math.min(Math.max(at.x - drift, 12), Math.max(12, (space || layout.width) - 12)) : undefined;
  const cards = data?.cards ?? [];
  // A question on a card nobody holds has no symbol to hang from.
  const unplaced = data?.questions?.filter(question => !graph.nodes.has(`you\n${question.id}`)) ?? [];
  const record = recordRead.record;
  const activity = recordRead.activity;

  // In Chat it is a dialog over the conversation that leaves the strip under it in reach; on its own page it is the page.
  return <section ref={root} className="tb-chat-wi" {...(onClose ? { role: 'dialog' } : {})} aria-modal={fullScreen || undefined} aria-labelledby={titleId} data-work-item-viewer={id}>
    <div ref={scroller} className="tb-chat-wi-scroll" tabIndex={0} data-plan-scroll>
      <div className="tb-chat-wi-page">
        <section className="tb-chat-wi-one" aria-label="Work item">
          <div className="tb-chat-wi-meta">
            <span className="tb-chat-wi-tag" data-tone={PILL_TONES[shown]} data-state={shown}>{stateIcon}{stateWords}</span>
            {idControl}
            {owner && <><span className="tb-chat-wi-hair" />
              <button type="button" className="tb-chat-wi-owner" onClick={() => pickAgent(owner.id)}>
                {glyphs.get(owner.id) && <GlyphMark glyph={glyphs.get(owner.id)!} />}<strong>{words.name(owner)}</strong> owns delivery
              </button></>}
            <span className="tb-chat-wi-spacer" />
            <button type="button" className="tb-chat-wi-control" aria-expanded={recordOpen} onClick={() => setRecordOpen(open => !open)}>
              <ViewIcon name="record" />Record<ViewIcon name="chevron" />
            </button>
            {onClose && <button ref={closeButton} type="button" className="tb-chat-wi-circle" title="Back to chat" aria-label="Close work item and return to chat"
              data-close onClick={onClose}><ViewIcon name="close" /></button>}
          </div>
          <div className="tb-chat-wi-brief" data-plan={views.length ? undefined : 'none'}>
            <div>
              <h1 id={titleId}>{title}</h1>
              <p className="tb-chat-wi-lede"><strong>{summary.lead}</strong>{summary.rest && ` ${summary.rest}`}</p>
              {idNotice}
              {recordOpen && <div className="tb-chat-wi-record" data-record>
                <div>
                  <div className="tb-chat-wi-kicker">Original request</div>
                  {record === undefined ? <p className="tb-chat-wi-quiet" role="status">Looking…</p>
                    : record === null ? <p className="tb-chat-wi-quiet">The request could not be read.</p>
                      : record.body ? <p className="tb-chat-wi-request">{formatVisibleIds(stripProvenanceMarkup(record.body)).trim()}</p>
                        : <p className="tb-chat-wi-quiet">This work item records no request text.</p>}
                  <div className="tb-chat-wi-about">
                    {owner && <span>Delivery owner · {words.name(owner)}</span>}
                    {record?.priority != null && <span>Priority {record.priority}</span>}
                    {(record?.createdAt ?? item?.createdAt) != null && <span>Opened {clockText((record?.createdAt ?? item?.createdAt)!, now)}</span>}
                    {record?.assignments != null && <span>{record.assignments} {record.assignments === 1 ? 'assignment' : 'assignments'}</span>}
                  </div>
                  {fullId ?? <span className="tb-chat-wi-fullid">{id}</span>}
                  {onInsert && <div className="tb-chat-wi-record-actions">
                    <button type="button" className="tb-chat-wi-smallbtn" onClick={onInsert}>Insert work item ID</button>
                  </div>}
                </div>
                <div>
                  <div className="tb-chat-wi-kicker">Latest activity</div>
                  {activity === undefined ? <p className="tb-chat-wi-quiet" role="status">Looking…</p>
                    : activity === null ? <p className="tb-chat-wi-quiet">The activity could not be read.</p>
                      : activity.length ? <ol>{activity.map((event, index) => <li key={index}>
                        <time dateTime={new Date(event.at).toISOString()}>{clockText(event.at, now)}</time>
                        <span>{activityText(event, cards, names, now)}</span></li>)}</ol>
                        : <p className="tb-chat-wi-quiet">No activity is recorded yet.</p>}
                </div>
              </div>}
            </div>
            {views.length > 0 && <ol className="tb-chat-wi-steps" aria-label="Plan steps" data-quiet={views.some(view => view.current) ? undefined : true}
              data-agents={views.some(view => rowAgents(view).length > 0) || undefined}>
              {rows.flatMap(row => {
                if (row.kind === 'step') return [stepRow(row.view, false)];
                const count = row.steps.length;
                // A run whose seals rest on evidence is no more current than that evidence.
                const past = evidencePast && row.steps.some(view => view.witness);
                const fold = <li key={`fold-${row.key}`} className="tb-chat-wi-step tb-chat-wi-fold" data-plan-fold={row.key} data-evidence-past={past || undefined}>
                  <button type="button" aria-expanded={row.open}
                    aria-label={`${count} steps, each marked done and ${row.steps.some(view => view.witness) ? `confirmed by someone else or by its evidence${past ? ', as last read' : ''}` : 'confirmed by someone else'}. ${row.open ? 'Hide' : 'Show'} these steps.`}
                    onClick={() => setUnfolded(previous => {
                      const next = new Set(previous);
                      if (row.open) next.delete(row.key); else next.add(row.key);
                      return next;
                    })}>
                    <Marker mark="sealed" folded />
                    <span className="tb-chat-wi-step-title">{count} confirmed steps{past && ', as last read'}<ViewIcon name="chevron" /></span>
                  </button>
                </li>;
                return row.open ? [fold, ...row.steps.map(view => stepRow(view, true))] : [fold];
              })}
            </ol>}
          </div>
        </section>

        <section className="tb-chat-wi-two" aria-label="Agent chain" aria-busy={status === 'looking'}>
          <div className="tb-chat-wi-chain-head">
            <h2>Agent chain</h2>
            {graph.order.length > 0 && <div className="tb-chat-wi-route">
              <span className="tb-chat-wi-legend">
                <svg viewBox="0 0 26 10" aria-hidden="true" focusable="false">
                  <path d="M1 5h18" stroke="currentColor" fill="none" strokeDasharray={graph.closed ? '4 3' : undefined} />
                  <path fill="currentColor" d="M25 5l-8 -3.3 1.5 3.3 -1.5 3.3Z" />
                </svg>{!graph.closed ? 'Depends on' : item?.state === 'closed' && item.closeReason === 'completed' ? 'Completed dependency' : 'Past dependency'}
              </span>
              {graph.path.length > 0 && <button type="button" className="tb-chat-wi-legend" title="Trace the critical path" aria-pressed={tracing} onClick={toggleTrace}>
                <svg viewBox="0 0 26 10" aria-hidden="true" focusable="false">
                  <path d="M1 5h24" className="tb-chat-wi-legend-key" /><circle cx="13" cy="5" r="2.8" fill="var(--focus)" />
                </svg>{tracing ? 'Show all branches' : 'Trace critical path'}
              </button>}
            </div>}
          </div>
          {status === 'looking' && !graph.order.length && <p className="tb-chat-wi-empty" role="status">Looking…</p>}
          {status === 'failed' && <p className="tb-chat-wi-empty">This could not be read. <button type="button" className="tb-chat-wi-textbtn" onClick={onRetry}>Try again</button></p>}
          {status === 'gone' && <p className="tb-chat-wi-empty">This work item is no longer available.</p>}
          {(status === 'ready' || status === 'updated') && !graph.order.length &&
            <p className="tb-chat-wi-empty">{ending || (status === 'updated' ? 'This changed since it was read.' : 'No agent holds an assignment on this work item.')}</p>}
          {graph.order.length > 0 && <>
            <div ref={diagram} className="tb-chat-wi-diagram" onScroll={event => setDrift(event.currentTarget.scrollLeft)}>
              <ChainDiagram graph={graph} layout={layout} captions={captions} glyphs={glyphs} words={words} lit={lit} active={active}
                primary={selected} tracing={tracing} onPick={pickAgent} />
            </div>
            <div ref={plate} className="tb-chat-wi-plate" style={pointer === undefined ? undefined : { ['--at' as string]: `${pointer}px` }}>
              <svg className="tb-chat-wi-nub" viewBox="0 0 20 10" aria-hidden="true" focusable="false">
                <path d="M0 10 10 0 20 10Z" /><path d="M1.5 9.5 10 1 18.5 9.5" />
              </svg>
              <div className="tb-chat-wi-readout" aria-live="polite" data-shape={tracing ? 'tracing' : link || lastSaid ? undefined : 'bare'}
                data-readout={tracing ? 'path' : selected ?? undefined}>
                {tracing ? <Fragment key="path">
                  <div className="tb-chat-wi-who"><svg className="tb-chat-wi-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">{viewIcons.target}</svg>
                    <div><div className="tb-chat-wi-who-line"><strong>Critical path</strong></div><span className="tb-chat-wi-role">What the work is waiting on</span></div></div>
                  <p className="tb-chat-wi-trace">{rich(traceText(graph, words, now))}</p>
                </Fragment> : node && <Fragment key={node.id}>
                  <div className="tb-chat-wi-who" data-tone={toneOf(node)}>
                    {glyphs.get(node.id) && <GlyphMark glyph={glyphs.get(node.id)!} />}
                    <div><div className="tb-chat-wi-who-line"><strong>{nodeName}</strong>
                      {words.status(node, true) && <span className="tb-chat-wi-stat"><i className="tb-chat-wi-dot" />{words.status(node, true)}</span>}</div>
                    <span className="tb-chat-wi-role">{words.role(node)}</span></div>
                  </div>
                  <dl className="tb-chat-wi-facts">{facts.map(fact => <div key={fact.label}><dt>{fact.label}</dt><dd>{fact.body}</dd></div>)}</dl>
                  {link ? <a className="tb-chat-wi-chatlink" href={link.href} {...(link.newTab && !link.here ? { target: '_blank', rel: 'noreferrer noopener' } : {})} data-agent-chat onClick={openChat}
                    aria-label={`Open ${nodeName}’s chat.${lastSaid ? ` Last message${lastSaid.at !== null ? `, ${clockText(lastSaid.at, now)}` : ''}: ${clip(plain(lastSaid.text), 240)}` : ''}`}>
                    {lastSaid && <span className="tb-chat-wi-quote">{plain(lastSaid.text)}{lastSaid.clipped && '…'}</span>}
                    <span className="tb-chat-wi-go"><ViewIcon name="chat" /><span>Open {nodeName}’s chat</span><ViewIcon name="right" />
                      {lastSaid && lastSaid.at !== null && <time dateTime={new Date(lastSaid.at).toISOString()}>{clockText(lastSaid.at, now)}</time>}</span>
                  </a> : lastSaid && <div className="tb-chat-wi-chatlink"><span className="tb-chat-wi-quote">{plain(lastSaid.text)}{lastSaid.clipped && '…'}</span></div>}
                </Fragment>}
              </div>
            </div>
          </>}
          {data && (data.questions === undefined || data.moreHolders > 0 || unplaced.length > 0) && <div className="tb-chat-wi-notes">
            {unplaced.map(question => <div key={question.id} data-question={question.id}>
              <p><b>Waiting on you.</b> {formatVisibleIds(stripProvenanceMarkup(question.question))}</p>
              {question.options.length > 0 && <ul>{question.options.map(option => <li key={option}>{plain(option)}</li>)}</ul>}
              <p>Asked by {plain(question.asker)}{question.raisedAt !== null && ` at ${clockText(question.raisedAt, now)}`}.
                {question.deadlineAt !== null && ` Answer by ${clockText(question.deadlineAt, now)}, ${untilText(question.deadlineAt, now)}.`}</p>
            </div>)}
            {data.questions === undefined && <p>Your open questions could not be read, so this may also be waiting on you.</p>}
            {data.moreHolders > 0 && <p>{data.moreHolders} more {data.moreHolders === 1 ? 'agent has' : 'agents have'} this work; what they are doing is not read.</p>}
          </div>}
        </section>
      </div>
    </div>
  </section>;
}
