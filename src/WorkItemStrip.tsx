import { nextWorkItemActivityGeneration } from './workItemActivity';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { formatVisibleIds } from './activityPresentation';
import { stripProvenanceMarkup } from './displayText';
import {
  AgentNames, foundState, readWorkItemSheet, type ChainStep, type WaitTarget, type WorkItemBreathing, type WorkItemCards,
  type WorkItemSheetData, type WorkItemSheetTransport, type WorkItemWait,
} from './workItemChain';
import { workItemBaseState, type WorkItemPill, type WorkItemPills, type WorkItemPillState } from './workItemPills';
import { isWorkItemId } from './workItemId';
import { orderByMention } from './workItemMentions';
import type { WorkItemCloseReason, WorkItemPlan, WorkItemSummary } from './types';
import { agoText, clockText, untilText } from './workItemTime';
import { WorkItemSheetLive, type WorkItemSheetLiveReads, type WorkItemSheetLiveView } from './workItemSheetLive';
import { WorkItemPlanSteps } from './WorkItemPlanSteps';
import './workItemPills.css';

const words: Readonly<Record<WorkItemPillState, string>> = {
  'not-started': 'No direct assignment', held: 'Assigned', working: 'Working now', 'between-hands': 'Between hands', done: 'Closed',
  failed: 'Failed', shelved: 'Shelved', waiting: 'Waiting', you: 'Waiting on you',
};

const paths = {
  'not-started': <path d="M12 5v14M5 12h14" />,
  held: <><path d="M5 20c0-3.6 3-6 7-6s7 2.4 7 6" /><circle cx="12" cy="8.5" r="3.5" /></>,
  working: <path d="M8.5 5.5v13l10.5-6.5z" />,
  'between-hands': <path d="M4 8.5h13M13.5 5l3.5 3.5-3.5 3.5M20 15.5H7M10.5 12 7 15.5l3.5 3.5" />,
  done: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  failed: <path d="M6 6l12 12M18 6 6 18" />,
  shelved: <path d="M9 6v12M15 6v12" />,
  waiting: <path d="M7 3.5h10M7 20.5h10M8 3.5c0 5 8 5 8 8.5s-8 3.5-8 8.5M16 3.5c0 5-8 5-8 8.5s8 3.5 8 8.5" />,
  you: <path d="M20.5 11.5a8.5 8.5 0 0 1-12.4 7.5L3.5 20.5l1.5-4.6a8.5 8.5 0 1 1 15.5-4.4z" />,
  unknown: <path d="M9 9.2a3 3 0 1 1 4.6 2.5c-1 .7-1.6 1.2-1.6 2.5M12 17.6v.2" />,
  loop: <path d="M4.5 12a7.5 7.5 0 0 1 12.8-5.3L20 9.4M20 4.5v4.9h-4.9M19.5 12a7.5 7.5 0 0 1-12.8 5.3L4 14.6M4 19.5v-4.9h4.9" />,
  layers: <><path d="M12 3.5 3 8.5l9 5 9-5z" /><path d="M3 13.5l9 5 9-5" /></>,
} as const;

const Icon = ({ name }: { readonly name: keyof typeof paths }) =>
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">{paths[name]}</svg>;

const plain = (value: string): string => formatVisibleIds(stripProvenanceMarkup(value)).replace(/\s+/g, ' ').trim();

/** Titles usually open with their product; the pill keeps the part that differs. */
export function pillTitle(title: string): string {
  const text = plain(title);
  const rest = /^[^:]{2,40}:\s+(.{4,})$/.exec(text)?.[1];
  return rest ?? text;
}

const closeWords: Readonly<Record<WorkItemCloseReason, string>> = {
  completed: 'Completed', canceled: 'Canceled', superseded: 'Superseded',
};

function stateText(state: WorkItemPillState, stale: boolean, item?: WorkItemSummary): string {
  if (stale && state === 'not-started') return 'Had no direct assignment';
  const reason = state === 'done' && item?.state === 'closed' ? item.closeReason : undefined;
  const word = (reason && closeWords[reason]) || words[state];
  return stale ? `Was ${word.toLowerCase()}` : word;
}

const Pill = memo(function Pill({ pill, onOpen, register }: {
  readonly pill: WorkItemPill;
  readonly onOpen: (id: string, trigger: HTMLElement) => void;
  readonly register: (id: string, element: HTMLElement | null) => void;
}) {
  const ref = useCallback((element: HTMLButtonElement | null) => { register(pill.id, element); }, [pill.id, register]);
  const text = stateText(pill.state, pill.stale, pill.summary);
  const full = plain(pill.title);
  return <button type="button" ref={ref} className={`tb-chat-work-pill${pill.stale ? ' tb-chat-work-pill-stale' : ''}`}
    data-state={pill.state} data-work-item={pill.id} title={full}
    aria-label={`${full}. ${text}${pill.stale ? '. Changed, not read again yet' : ''}`} onClick={(event) => onOpen(pill.id, event.currentTarget)}>
    <span className={`tb-chat-work-disc${pill.state === 'working' ? ' tb-chat-work-ring' : ''}`}><Icon name={pill.state} /></span>
    <span className="tb-chat-work-pill-text">
      <span className="tb-chat-work-pill-title">{pillTitle(pill.title)}</span>
      <span className="tb-chat-work-pill-state">{text}</span>
    </span>
  </button>;
});

const HIDDEN_KEY = 'tb-chat-work-items-hidden';
export function readHidden(): boolean {
  try { return window.localStorage.getItem(HIDDEN_KEY) === '1'; } catch { return false; }
}
export function writeHidden(hidden: boolean): void {
  try {
    if (hidden) window.localStorage.setItem(HIDDEN_KEY, '1');
    else window.localStorage.removeItem(HIDDEN_KEY);
  } catch { /* Storage may be unavailable. */ }
}

const NO_MENTIONS: readonly string[] = [];
/** A strip scrolled this recently is still being scrolled by the reader. */
const STRIP_SCROLL_SETTLE_MS = 400;

const touchStrip = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
  window.matchMedia('(hover: none), (pointer: coarse)').matches;

/** The strip above the message box. It is absent while there is nothing to show. */
export function WorkItemStrip({ pills, folded, fetchFailed, onOpen, onShown, mentioned = NO_MENTIONS, decisions, decisionCount = 0, onSearch }: {
  /** Work item search. Its button sits beyond the leftmost pill: shown with a mouse, revealed on touch by swiping right. */
  readonly onSearch?: (trigger: HTMLElement) => void;
  readonly decisions?: ReactNode;
  readonly decisionCount?: number;
  readonly pills: WorkItemPills;
  /** Work items the loaded messages mention, most recent first; their pills lead the strip. */
  readonly mentioned?: readonly string[];
  readonly fetchFailed?: boolean;
  /** Too little conversation is left to spend a row on pills. */
  readonly folded: boolean;
  readonly onOpen: (id: string, trigger: HTMLElement) => void;
  readonly onShown: (shown: boolean) => void;
}) {
  const snapshot = useSyncExternalStore(pills.subscribe, pills.getSnapshot, pills.getSnapshot);
  const ordered = useMemo(() => orderByMention(snapshot, mentioned), [snapshot, mentioned]);
  // The pill a mention put first. When a mention puts a different pill there, the
  // strip returns to its start so that pill is in view, unless the reader is using it.
  const leader = ordered !== snapshot ? ordered[0]?.id : undefined;
  const shownLeader = useRef(leader);
  const pressed = useRef(false);
  const scrolledAt = useRef(-Infinity);
  const [hidden, setHidden] = useState(readHidden);
  const [expandedWhileFolded, setExpandedWhileFolded] = useState(false);
  const closed = hidden || (folded && !expandedWhileFolded);
  useLayoutEffect(() => {
    if (!folded) setExpandedWhileFolded(false);
  }, [folded]);
  const scroller = useRef<HTMLDivElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const spacer = useRef<HTMLSpanElement>(null);
  /** Where the strip rests: at its start with a mouse; on touch, with the search button just out of view to the left. */
  const rest = useCallback(() => {
    const box = scroller.current;
    const button = searchButton.current;
    if (!box) return;
    if (spacer.current) spacer.current.style.width = '0px';
    if (!button || !touchStrip()) { box.scrollLeft = 0; return; }
    const hide = button.offsetWidth + (parseFloat(getComputedStyle(box).columnGap) || 0);
    if (spacer.current) spacer.current.style.width = `${Math.max(0, box.clientWidth + hide - box.scrollWidth)}px`;
    box.scrollLeft = hide;
  }, []);
  const elements = useRef(new Map<string, HTMLElement>());
  const inView = useRef(new Set<string>());
  const observer = useRef<IntersectionObserver | undefined>(undefined);
  const shown = snapshot.length + decisionCount > 0;

  const report = useCallback(() => {
    pills.setVisible(new Set(inView.current), pageShown());
  }, [pills]);
  const register = useCallback((id: string, element: HTMLElement | null) => {
    const previous = elements.current.get(id);
    if (previous) observer.current?.unobserve(previous);
    if (element) {
      elements.current.set(id, element);
      observer.current?.observe(element);
    } else if (elements.current.delete(id) && inView.current.delete(id)) report();
  }, [report]);

  const stripShown = shown || fetchFailed === true;
  useLayoutEffect(() => { onShown(stripShown); return () => onShown(false); }, [onShown, stripShown]);
  useEffect(() => {
    if (closed || !scroller.current || typeof IntersectionObserver === 'undefined') return;
    observer.current = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.workItem!;
        if (entry.intersectionRatio >= 0.5) inView.current.add(id);
        else inView.current.delete(id);
      }
      report();
    }, { root: scroller.current, threshold: 0.5 });
    for (const element of elements.current.values()) observer.current.observe(element);
    return () => {
      observer.current?.disconnect();
      observer.current = undefined;
      inView.current.clear();
      report();
    };
  }, [closed, report, shown]);
  useEffect(() => {
    document.addEventListener('visibilitychange', report);
    return () => document.removeEventListener('visibilitychange', report);
  }, [report]);

  useLayoutEffect(() => {
    if (shownLeader.current === leader) return;
    shownLeader.current = leader;
    const box = scroller.current;
    if (!leader || !box || pressed.current || box.contains(document.activeElement) ||
      performance.now() - scrolledAt.current < STRIP_SCROLL_SETTLE_MS) return;
    rest();
  }, [leader, rest]);
  const searchable = Boolean(onSearch);
  useLayoutEffect(() => {
    if (closed || !searchable) return;
    rest();
    window.addEventListener('resize', rest);
    return () => window.removeEventListener('resize', rest);
  }, [closed, searchable, shown, rest]);
  useEffect(() => {
    const release = () => { pressed.current = false; };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    return () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
    };
  }, []);

  if (!stripShown) return null;
  const running = snapshot.some((pill) => pill.state === 'working');
  const count = snapshot.length + decisionCount;
  const label = decisionCount ? `${closed ? 'Show' : 'Hide'} ${count} decisions and work items` : `${closed ? 'Show' : 'Hide'} ${count} work ${count === 1 ? 'item' : 'items'}`;
  return <div className={`tb-chat-work-items tb-chat-work-strip${closed ? ' tb-chat-work-strip-closed' : ''}`}>
    {fetchFailed && <span className="tb-chat-work-fetch-failed" role="status">Couldn’t load work items</span>}
    {shown && <button type="button" className="tb-chat-work-toggle" aria-expanded={!closed} aria-label={label} title={label}
      onPointerDown={(event) => {
        if (event.isPrimary && event.button === 0 &&
          event.currentTarget.closest('.tb-chat')?.querySelector('.tb-chat-input-shell textarea') === document.activeElement) {
          event.preventDefault();
        }
      }}
      onClick={() => {
        if (folded) setExpandedWhileFolded(closed);
        setHidden(!closed);
        writeHidden(!closed);
      }}>
      <Icon name="layers" />
      {closed && <span>{count}</span>}
      {closed && running && <span className="tb-chat-work-toggle-running" aria-hidden="true" />}
    </button>}
    {shown && !closed && <div ref={scroller} className="tb-chat-work-scroller" role="group" aria-label="Work items"
      onPointerDown={() => { pressed.current = true; }} onScroll={() => { scrolledAt.current = performance.now(); }}>
      {onSearch && <button ref={searchButton} type="button" className="tb-chat-work-search-button" aria-label="Search work items"
        title="Search work items" onClick={(event) => onSearch(event.currentTarget)}>
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.5 15.5 20.5 20.5" /></svg>
      </button>}
      {decisions}
      {ordered.map((pill) => <Pill key={pill.id} pill={pill} onOpen={onOpen} register={register} />)}
      {onSearch && <span ref={spacer} className="tb-chat-work-strip-spacer" aria-hidden="true" />}
    </div>}
  </div>;
}

function When({ since, until, untilLabel, strong = false, now }: {
  readonly since: number | null; readonly until: number | null; readonly untilLabel: string;
  readonly strong?: boolean; readonly now: number;
}) {
  if (since === null && until === null) return null;
  return <dl className={`tb-chat-work-when${strong ? ' tb-chat-work-when-strong' : ''}`}>
    {since !== null && <><dt>Since</dt><dd><b>{clockText(since, now)}</b> · {agoText(since, now)}</dd></>}
    {until !== null && <><dt>{untilLabel}</dt><dd className="tb-chat-work-until"><b>{clockText(until, now)}</b> · {untilText(until, now)}</dd></>}
  </dl>;
}

function waitText(target: Exclude<WaitTarget, { kind: 'time' }>): ReactNode {
  switch (target.kind) {
    case 'item': return <>Waits for a notice about <b>{plain(target.title)}</b>.</>;
    case 'notice': return <>Waits for a notice named <b>{plain(target.name)}</b>
      {target.scope && <> ({plain(target.scope)})</>}.</>;
    case 'agent': return <>Cannot go on until <b>{plain(target.agent)}</b> answers.</>;
  }
}

const endText: Readonly<Record<string, string>> = { closed: 'is done', failed: 'failed', iceboxed: 'is shelved' };
const unreadable: Readonly<Record<Exclude<Extract<ChainStep, { kind: 'unreadable' }>['what'], 'time'>, readonly [string, string]>> = {
  notice: ['Can’t tell who will send it', 'The notice names no work item that can be looked up, and Tightbeam does not record who will send it.'],
  item: ['Can’t tell what comes next', 'What this waits on could not be read.'],
  wait: ['This wait could not be read', 'It may just have ended.'],
};

function Step({ step, now, groupAgent }: {
  readonly step: ChainStep; readonly now: number; readonly groupAgent?: string;
}) {
  const actorAlreadyShown = 'agent' in step && groupAgent === plain(step.agent);
  const purpose = actorAlreadyShown && step.kind === 'wait' && step.reason ? plain(step.reason) : '';
  const line = (icon: keyof typeof paths, kind: string, title: string, body: ReactNode, extra?: ReactNode, ring = false) =>
    <li className={`tb-chat-work-step tb-chat-work-step-${kind}`}>
      <span className={`tb-chat-work-node${ring ? ' tb-chat-work-ring' : ''}`}><Icon name={icon} /></span>
      <div>{purpose ? <h3>{purpose}</h3> : !actorAlreadyShown && <h3>{plain(title)}</h3>}{body !== null && <p className="tb-chat-work-what">{body}</p>}{extra}</div>
    </li>;
  switch (step.kind) {
    case 'wait': {
      if (step.target.kind === 'time') {
        const reason = step.reason ? plain(step.reason) : '';
        const checkLabel = step.until !== null && step.until > now ? 'Next check' : 'Scheduled check';
        return line('waiting', 'wait', step.agent, step.recurring ? 'Checks on a recurring schedule.' : null, <>
          {reason && !purpose && <p className="tb-chat-work-why">{reason}</p>}
          <When since={step.since} until={step.until} untilLabel={checkLabel} strong now={now} />
        </>);
      }
      return line('waiting', 'wait', step.agent, waitText(step.target), <>
        <When since={step.since} until={step.until} untilLabel="At the latest" now={now} />
        {!purpose && <p className={`tb-chat-work-why${step.reason ? '' : ' tb-chat-work-why-none'}`}>{step.reason ? plain(step.reason) : 'No reason given'}</p>}
        {!step.tied && <p className="tb-chat-work-note">The agent did not tie this wait to this work item. It may be for other work it has.</p>}
        {step.setByOther && <p className="tb-chat-work-note">Someone else set this reminder.</p>}
      </>);
    }
    case 'running': return line('working', 'run', step.agent, step.tied
      ? <>Running a turn on {step.title ? <b>{plain(step.title)}</b> : 'this work'} now.</>
      : 'Running a turn now. It is not tied to this work, so it may be about something else.',
    <When since={step.since} until={null} untilLabel="" now={now} />, true);
    case 'queued': return line('held', 'idle', step.agent, 'Has a message or turn about to start.');
    case 'idle': return line('held', 'idle', step.agent, <>Has {step.title ? <b>{plain(step.title)}</b> : 'this work'}. No turn is running and no wait is set, so nothing is moving.
      {step.endedAt !== null && ` Its last turn ended ${agoText(step.endedAt, now)}.`}</>);
    case 'retired': return line('between-hands', 'idle', step.agent, 'This agent has been retired while still holding the work, so nobody is on it.');
    case 'ended': return line('done', 'idle', step.title, `That work ${endText[step.state] ?? 'has ended'}. The notice has not come.`);
    case 'nobody': return line('between-hands', 'idle', step.title, 'No agent has that work now.');
    case 'loop': return line('loop', 'loop', 'This comes back to where it started', <>It leads back to <b>{plain(step.title)}</b>, so each waits for the other and neither is running.</>);
    case 'limit': return line('unknown', 'unknown', 'Stopped here', 'There is more, but a tap follows only so far.');
    case 'unreadable': return step.what === 'time' ? null : line('unknown', 'unknown', unreadable[step.what][0], unreadable[step.what][1]);
  }
}

const endings: Readonly<Partial<Record<WorkItemPillState, string>>> = {
  'not-started': 'Work tracked on a separate item doesn’t affect this status.',
  'between-hands': 'It was started and no agent has it now.',
  failed: 'Ended without being done.', shelved: 'Put aside on purpose.',
};

type SheetState = { readonly status: 'looking' } | { readonly status: 'failed' } | { readonly status: 'gone' }
  | { readonly status: 'ready'; readonly data: WorkItemSheetData } | { readonly status: 'updated' };

type SheetReads = WorkItemSheetTransport & Partial<WorkItemSheetLiveReads>;
const liveReads = (transport: SheetReads): WorkItemSheetLiveReads | undefined =>
  transport.readAssignment && transport.readQuestion && transport.readSession && transport.readTurn
    ? transport as WorkItemSheetLiveReads : undefined;
const NO_LIVE: WorkItemSheetLiveView = { data: undefined };
const noLive = () => () => {};
const pageShown = () => typeof document === 'undefined' || document.visibilityState === 'visible';
/**
 * The sheet's reads, taking a wait or item from a notice's read in the same cycle
 * instead of reading it again, and noting whether any read failed: a later read
 * with a failed part would show less than is already shown.
 */
function viaLive(transport: WorkItemSheetTransport, live: WorkItemSheetLive) {
  let failed = false;
  let reusedCovered = false;
  let cards: WorkItemCards | undefined;
  const covered = new Map<string, WorkItemBreathing | WorkItemWait>();
  const watch = <T,>(read: Promise<T>): Promise<T> => read.catch((error: unknown) => { failed = true; throw error; });
  const reads: WorkItemSheetTransport = {
    readCards: async (id, signal) => {
      const cached = live.reuse<WorkItemCards>(`cards ${id}`);
      if (cached) reusedCovered = true;
      const result = await (cached ?? watch(transport.readCards(id, signal)));
      cards = result && !cached ? live.currentCards(result) : result;
      return cards;
    },
    readItem: (id, signal) => live.reuse<WorkItemSummary | undefined>(`item ${id}`) ?? watch(transport.readItem(id, signal)),
    readBreathing: async (kind, id, signal) => {
      const key = `breathing ${id}`;
      const assignment = kind === 'assignment' && cards?.cards.some(card => card.open && card.id === id);
      const cached = assignment && live.reuse<WorkItemBreathing>(key);
      if (cached) reusedCovered = true;
      const row = await (cached || watch(transport.readBreathing(kind, id, signal)));
      if (assignment && row) covered.set(key, row);
      return row;
    },
    readWait: async (id, signal) => {
      const key = `wake ${id}`;
      const row = await (live.reuse<WorkItemWait | undefined>(key) ?? watch(transport.readWait(id, signal)));
      if (row && cards && (row.workItemId ? row.workItemId === cards.item.id :
        row.assignmentId && cards.cards.some(card => card.open && card.id === row.assignmentId))) {
        covered.set(key, row);
      }
      return row;
    },
    readMyQuestions: (signal) => watch(transport.readMyQuestions(signal)),
    readAgentQuestions: (raisers, signal) => watch(transport.readAgentQuestions(raisers, signal)),
    readAgentName: (key, signal) => watch(transport.readAgentName(key, signal)),
  };
  return { reads, covered, failed: () => failed, reusedCovered: () => reusedCovered };
}

/** Agents a plan names, so each can be named once rather than shown by key. */
function planSessions(plan: WorkItemPlan | undefined): readonly string[] {
  if (!plan) return [];
  const keys = new Set<string>();
  if (plan.updatedBySession) keys.add(plan.updatedBySession);
  for (const step of plan.steps) {
    if (step.updatedBySession) keys.add(step.updatedBySession);
    for (const row of step.confirmations) if (row.bySession) keys.add(row.bySession);
  }
  return [...keys];
}

/**
 * The work item viewer. Embedded in Chat it is a dialog that the reader closes with its x;
 * standalone it is the page itself. Both are this one component. With a plan it shows the
 * plan's steps; on Gateways without plans, and for items with none, the current state.
 * Everything here is read only because the reader opened this one item, or because a notice
 * named a record it shows.
 */
export function WorkItemSheet({ id, pills, transport, names, onClose, onInsert, onWebLinkClick, focusStep, standalone = false }: {
  readonly id: string;
  readonly pills: WorkItemPills;
  readonly transport: SheetReads;
  readonly names: AgentNames;
  /** Absent on the standalone page, which has nothing to return to. */
  readonly onClose?: () => void;
  readonly onInsert?: (id: string) => boolean;
  readonly onWebLinkClick?: (url: URL) => boolean;
  /** A plan step to open the viewer at. */
  readonly focusStep?: string;
  readonly standalone?: boolean;
}) {
  const snapshot = useSyncExternalStore(pills.subscribe, pills.getSnapshot, pills.getSnapshot);
  const pill = snapshot.find((row) => row.id === id);
  // Finished work that has not changed since its one read needs nothing more. Open
  // work is always read: a question can be open with no agent holding it.
  const settled = pill && !pill.stale && pill.summary.state !== 'open';
  const [state, setState] = useState<SheetState>({ status: 'looking' });
  const [attempt, setAttempt] = useState(0);
  const [copyFeedback, setCopyFeedback] = useState<{ status: 'copied' | 'unavailable' }>();
  const [now, setNow] = useState(() => Date.now());
  const sheet = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const readNow = useRef(!settled);
  // Open work stays current from notices while the dialog is open, when the connection can carry its subscriptions.
  const [live, setLive] = useState<WorkItemSheetLive>();
  const liveView = useSyncExternalStore(live?.subscribe ?? noLive, live?.getSnapshot ?? (() => NO_LIVE), live?.getSnapshot ?? (() => NO_LIVE));
  // The latest item read that carries the plan: the item read itself, not the card roster.
  const [planSeen, setPlanSeen] = useState<WorkItemSummary>();
  // Once a read says the reader can no longer see the item, nothing read before may show its plan again.
  const unavailable = useRef(false);
  const readOrder = useRef({ issued: 0, applied: 0 });
  const notePlan = useCallback((summary: WorkItemSummary) => {
    if (summary.id !== id || unavailable.current) return;
    setPlanSeen(previous => !previous || summary.rowVersion >= previous.rowVersion ? summary : previous);
  }, [id]);
  const [, setNamed] = useState(0);

  useEffect(() => {
    if (!readNow.current) return;
    const controller = new AbortController();
    setState({ status: 'looking' });
    const reads = liveReads(transport);
    let sheetLive: WorkItemSheetLive | undefined;
    let handle: ReturnType<WorkItemPills['openSheet']> | undefined;
    let stopSessions: (() => void) | undefined;
    /** The bounded opening and recovery read. A visible cycle reuses facts covered by notices. */
    const readSheet = (again: boolean, stop?: AbortSignal) => {
      // An answer older than one already shown, or than a read that found the item gone, never replaces it.
      const order = ++readOrder.current.issued;
      const seen = pills.changesSeen(id);
      const generation = nextWorkItemActivityGeneration();
      const startedIn = sheetLive?.currentGeneration();
      // A later read stops when the page is hidden, as well as when the dialog closes.
      const local = new AbortController();
      const abort = () => local.abort();
      controller.signal.addEventListener('abort', abort, { once: true });
      stop?.addEventListener('abort', abort, { once: true });
      if (controller.signal.aborted || stop?.aborted) local.abort();
      const stopped = () => local.signal.aborted;
      // A wait or item a notice already read in this cycle is taken from that read.
      const tracked = sheetLive ? viaLive(transport, sheetLive) : undefined;
      return readWorkItemSheet(id, tracked?.reads ?? transport, names, local.signal).then((data) => {
        if (stopped()) return;
        if (!again) opening = 'done';
        // A later read with any part that failed would show less than is shown: keep what is shown.
        if (again && tracked?.failed()) { sheetLive?.readFailed(startedIn); return; }
        if (order < readOrder.current.applied) return;
        readOrder.current.applied = order;
        setNow(Date.now());
        unavailable.current = !data;
        if (!data) setPlanSeen(undefined);
        setState(data ? { status: 'ready', data } : { status: 'gone' });
        if (data) {
          const running = data.groups.flatMap(({ steps: [step] }) =>
            step?.kind === 'running' && step.tied && step.turnSeq !== undefined ? [step.turnSeq] : []);
          if (tracked?.reusedCovered()) pills.acceptItem(data.item, seen);
          else pills.acceptRead(data.item, seen, running, data.assignmentRunning, generation, data.holderActivity, data.assignmentTurns);
          sheetLive?.setBase(data, startedIn, tracked?.covered);
          if (sheetLive) handle?.setSessions(sheetLive.sessions());
        } else {
          // The item is gone for this reader; there is nothing more to keep current.
          end();
        }
      }, () => {
        if (stopped()) return;
        if (!again) opening = 'done';
        // A later read that fails keeps what is shown and is tried again on the next cycle.
        if (again) sheetLive?.readFailed(startedIn);
        else setState({ status: 'failed' });
      });
    };
    if (reads && pills.sheetSupported()) {
      sheetLive = new WorkItemSheetLive({ id, reads, names,
        onItem: (summary, seen) => { pills.acceptItem(summary, seen); notePlan(summary); },
        // Authoritative: other reads that still return the item (its cards) do not bring it back.
        onUnavailable: () => pills.noteUnavailable(id),
        changesSeen: () => pills.changesSeen(id),
        onRead: (signal) => { void readSheet(true, signal); },
        itemTitle: (other) => pills.getSnapshot().find(pill => pill.id === other)?.title });
      sheetLive.setActive(pageShown());
      handle = pills.openSheet(id, sheetLive);
      let sessions: readonly string[] = [];
      stopSessions = sheetLive.subscribe(() => {
        const next = sheetLive?.sessions() ?? [];
        if (next.length === sessions.length && next.every((key, at) => key === sessions[at])) return;
        sessions = next;
        handle?.setSessions(next);
      });
    }
    setLive(sheetLive);
    // With live updates, the opening read also makes no read while the page is
    // hidden: hidden mid-read, it stops, and runs again when the page is shown.
    let opening: 'waiting' | 'reading' | 'owed' | 'done' = 'waiting';
    let openingStop: AbortController | undefined;
    // A read elsewhere that finds the item gone ends live updates here as a read of ours would:
    // what they kept is dropped, so only a new, successful read (Try again or reopening) shows it.
    // It is final for this opening too: a wait for the subscription, a read owed until the page
    // is shown, or one in flight never starts or applies another read after it.
    const end = () => {
      opening = 'done';
      controller.abort();
      stopSessions?.();
      handle?.close();
      sheetLive?.dispose();
      stopSessions = undefined;
      handle = undefined;
      sheetLive = undefined;
      setLive(undefined);
    };
    const stopUnavailable = pills.onUnavailable(other => { if (other === id) end(); });
    const startOpening = () => {
      if (controller.signal.aborted || opening === 'done') return;
      if (sheetLive && !pageShown()) { opening = 'owed'; return; }
      opening = 'reading';
      openingStop = sheetLive ? new AbortController() : undefined;
      void readSheet(false, openingStop?.signal);
    };
    const visibility = () => {
      const shown = pageShown();
      if (!shown && opening === 'reading' && openingStop) { openingStop.abort(); opening = 'owed'; }
      sheetLive?.setActive(shown);
      if (shown && opening === 'owed') startOpening();
    };
    document.addEventListener('visibilitychange', visibility);
    // Subscribe before the opening read, so nothing falls between them.
    void (handle?.ready ?? Promise.resolve()).catch(() => {}).then(startOpening);
    return () => {
      controller.abort();
      stopUnavailable();
      document.removeEventListener('visibilitychange', visibility);
      stopSessions?.();
      handle?.close();
      sheetLive?.dispose();
    };
  }, [attempt, id, names, pills, transport, notePlan]);
  // Any read of this item that finds it gone for the reader, whoever made it, is final for
  // what is shown: the plan and its confirmations go, and no read made before it comes back.
  useEffect(() => pills.onUnavailable(other => {
    if (other !== id) return;
    readOrder.current.applied = ++readOrder.current.issued;
    unavailable.current = true;
    readNow.current = true;
    setPlanSeen(undefined);
    setState({ status: 'gone' });
  }), [id, pills]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (copyFeedback?.status !== 'copied') return;
    const timer = setTimeout(() => setCopyFeedback(undefined), 1_500);
    return () => clearTimeout(timer);
  }, [copyFeedback]);
  useLayoutEffect(() => { closeButton.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    if (!onClose) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') { event.preventDefault(); onClose(); return; }
      if (event.key !== 'Tab' || !sheet.current) return;
      const stops = [...sheet.current.querySelectorAll<HTMLElement>('button, a[href], [tabindex="0"]')];
      const index = stops.indexOf(document.activeElement as HTMLElement);
      const next = stops[(index + (event.shiftKey ? -1 : 1) + stops.length) % stops.length];
      event.preventDefault();
      next?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // The plan rides on every item read this dialog already makes: the pill, the sheet's own
  // read and live item updates. The newest of them wins. Gateways without plans send none.
  const sheetItem = state.status === 'ready' ? (liveView.data ?? state.data).item : undefined;
  const plan = state.status === 'gone' ? undefined : [pill?.summary, sheetItem, planSeen].reduce<WorkItemSummary | undefined>((best, row) =>
    row && row.id === id && (!best || row.rowVersion > best.rowVersion) ? row : best, undefined)?.plan;
  const planKeys = planSessions(plan).filter(key => !names.get(key)).join('\n');
  const namesAsked = useRef(new Set<string>());
  // Names are read for as long as the viewer is open; one arriving must not stop the others.
  const namesLifetime = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const lifetime = new AbortController();
    namesLifetime.current = lifetime;
    return () => { lifetime.abort(); namesAsked.current.clear(); };
  }, [names, transport]);
  useEffect(() => {
    const signal = namesLifetime.current?.signal;
    if (!signal || signal.aborted) return;
    for (const key of planKeys ? planKeys.split('\n') : []) {
      if (namesAsked.current.has(key)) continue;
      namesAsked.current.add(key);
      transport.readAgentName(key, signal).then(found => {
        if (found) { names.set(key, found); setNamed(value => value + 1); }
      }, () => { namesAsked.current.delete(key); });
    }
  }, [planKeys, names, transport]);

  const copyId = async () => {
    try {
      await navigator.clipboard.writeText(id);
      setCopyFeedback({ status: 'copied' });
    } catch {
      setCopyFeedback({ status: 'unavailable' });
    }
  };
  const tap = state.status === 'ready' ? liveView.data ?? state.data : undefined;
  const summary = pill?.summary;
  const item = tap && (!summary || tap.item.rowVersion > summary.rowVersion) ? tap.item : summary;
  const sameHolders = tap && item && tap.item.holders.length === item.holders.length &&
    tap.item.holders.every(holder => item.holders.includes(holder));
  // A state change can invalidate the tap's wait chain and questions; without live
  // updates, so can a holder change. Discard those details so a later return to
  // the same state cannot revive them.
  const kept = tap && item && tap.item.state === item.state && (sameHolders || live) ? tap : undefined;
  // With live updates, a holder who left drops out, and one who joined is counted
  // until the dialog can read what they do.
  const data = kept && live && !sameHolders && item ? {
    ...kept,
    groups: kept.groups.filter(group => !group.holder || item.holders.includes(group.holder)),
    ...(() => {
      // An agent the live card rows already counted is not counted again from the item.
      const joined = item.holders.filter(holder => !kept.item.holders.includes(holder) &&
        !kept.groups.some(group => group.holder === holder) && !kept.joined?.includes(holder)).length;
      return joined ? { moreHolders: kept.moreHolders + joined } : {};
    })(),
  } : kept;
  const currentGroups = data?.groups.flatMap(group => {
    const steps = group.steps.filter(step =>
      step.kind !== 'running' || step.turnSeq === undefined ||
        (!pill?.endedTurns?.has(step.turnSeq) && !pill?.lapsedTurns?.has(step.turnSeq)));
    return steps.length ? [{ ...group, steps }] : [];
  }) ?? [];
  const groups = currentGroups.flatMap(group => {
    const steps = group.steps.filter(step =>
      !(step.kind === 'wait' && step.target.kind === 'time' && !step.tied) &&
      !(step.kind === 'unreadable' && step.what === 'time'));
    return steps.length ? [{ ...group, steps }] : [];
  }) ?? [];
  useLayoutEffect(() => {
    if (tap && !data) setState({ status: 'updated' });
  }, [tap, data]);
  const base = item && item !== summary ? workItemBaseState(item, pill?.endedTurns) : pill?.state ?? 'held';
  const found = data && foundState({ ...data, groups: currentGroups });
  // A turn the strip confirmed running outranks a wait the dialog read earlier.
  const shown: WorkItemPillState = (live && found !== 'you' && item?.state === 'open' && pill?.state === 'working' ? 'working' : found) ??
    (item?.state === 'open' && pill?.batchActive ? 'working' : base);
  const ended = base === 'done' ? `${stateText(base, false, item)}.` : item && endings[base];
  const canUseId = state.status !== 'gone' && item && isWorkItemId(id);
  const shortId = formatVisibleIds(id);
  const copied = copyFeedback?.status === 'copied';
  const lead = shown === 'you' ? 'The next move is yours.' : undefined;
  const body = <section ref={sheet} className={`tb-chat-work-sheet tb-chat-work-viewer${plan ? ' tb-chat-work-viewer-plan' : ''}`}
      {...(standalone ? { 'aria-labelledby': titleId } : { role: 'dialog', 'aria-modal': true, 'aria-labelledby': titleId })}
      data-work-item-viewer={id}>
      {onClose && <button ref={closeButton} type="button" className="tb-chat-modal-close" aria-label="Close work item" onClick={onClose}>×</button>}
      <div className="tb-chat-work-sheet-scroll" tabIndex={0} data-plan-scroll>
        <header>
          <div className="tb-chat-work-sheet-meta">
            <span className="tb-chat-work-chip" data-state={shown}><Icon name={shown} />
              {stateText(shown, pill?.stale === true && !data, item)}</span>
            {canUseId && (standalone ? <>
              <button type="button" className="tb-chat-work-id-caption"
                onClick={() => { void copyId(); }}>
                {copied ? <><Icon name="done" /> Copied</> : <>{shortId} · Copy ID</>}
              </button>
              <span className="tb-chat-sr-only" role="status">{copied ? 'Copied' : ''}</span>
            </> : <a className="tb-chat-work-id-caption" href={`/work-items/${encodeURIComponent(id)}`}
              target="_blank" rel="noreferrer noopener" onClick={onWebLinkClick ? (event) => {
                if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                if (onWebLinkClick(new URL(event.currentTarget.href))) event.preventDefault();
              } : undefined}>{shortId}</a>)}
          </div>
          <h2 id={titleId}>{item ? plain(item.title) : 'Work item'}</h2>
          {canUseId && onInsert && <button type="button" className="tb-chat-work-id-action" onClick={() => {
            if (!onInsert(id)) setCopyFeedback({ status: 'unavailable' });
          }}>
            Insert work item ID
          </button>}
        </header>
        <div className="tb-chat-work-sheet-body" aria-live="polite" aria-busy={state.status === 'looking' && readNow.current}>
          {canUseId && copyFeedback?.status === 'unavailable' && <p role="status">Select the work item ID to copy it. <code>{id}</code></p>}
          {(settled || state.status === 'updated') && !data && ended && <p className="tb-chat-work-box">{ended}{item?.failReason && ` ${plain(item.failReason)}`}</p>}
          {readNow.current && state.status === 'looking' && <p className="tb-chat-work-note" role="status">Looking…</p>}
          {readNow.current && state.status === 'gone' && <p className="tb-chat-work-box">This work item is no longer available.</p>}
          {readNow.current && state.status === 'failed' && <p className="tb-chat-work-box">This could not be read. <button type="button"
            onClick={() => setAttempt((value) => value + 1)}>Try again</button></p>}
          {data && <>
            {lead && <p>{lead}</p>}
            {data.questions === undefined && <p className="tb-chat-work-note">Your open questions could not be read, so this may also be waiting on you.</p>}
            {data.questions?.map((question) => <div className="tb-chat-work-question" key={question.id}>
              <h3>Waiting on you</h3>
              <p className="tb-chat-work-question-text">{formatVisibleIds(stripProvenanceMarkup(question.question))}</p>
              {question.options.length > 0 && <ul>{question.options.map((option) => <li key={option}>{plain(option)}</li>)}</ul>}
              <When since={question.raisedAt} until={question.deadlineAt} untilLabel="Answer by" now={now} />
              <p className="tb-chat-work-note">Asked by {plain(question.asker)}</p>
            </div>)}
            {!plan && <>
              {groups.map((group, index) => <div key={index}>
                {groups.length > 1 && <p className="tb-chat-work-group">{plain(group.agent)}</p>}
                <ol className="tb-chat-work-chain">{group.steps.map((step, at) => <Step key={at} step={step} now={now}
                  groupAgent={groups.length > 1 && at === 0 ? plain(group.agent) : undefined} />)}</ol>
              </div>)}
              {data.moreHolders > 0 && <p className="tb-chat-work-note">{data.moreHolders} more {data.moreHolders === 1 ? 'agent has' : 'agents have'} this work.</p>}
              {groups.length === 0 && ended && <p className="tb-chat-work-box">{ended}{item?.failReason && ` ${plain(item.failReason)}`}</p>}
            </>}
          </>}
          {plan && <WorkItemPlanSteps plan={plan} name={key => names.get(key)} now={now} focusStep={focusStep} />}
        </div>
      </div>
    </section>;
  if (standalone) return <div className="tb-chat-work-items tb-chat-work-standalone">{body}</div>;
  return <div className="tb-chat-work-items tb-chat-work-layer tb-chat-work-viewer-layer">
    <button type="button" className="tb-chat-work-scrim" aria-label="Close work item" tabIndex={-1} onClick={onClose} />
    {body}
  </div>;
}

/** Strip and sheet together, for one opened conversation. */
export function WorkItems({ pills, transport, folded, fetchFailed, onShown, openId, openStep, onOpen, onClose, onInsert, mentioned, decisions, decisionCount, onSearch, onWebLinkClick }: {
  readonly decisions?: ReactNode;
  readonly decisionCount?: number;
  readonly pills: WorkItemPills;
  readonly mentioned?: readonly string[];
  readonly transport: SheetReads;
  readonly folded: boolean;
  readonly onShown: (shown: boolean) => void;
  readonly fetchFailed?: boolean;
  readonly openId?: string;
  /** A plan step to open the viewer at. */
  readonly openStep?: string;
  readonly onOpen: (id: string, trigger: HTMLElement) => void;
  readonly onClose: () => void;
  readonly onInsert?: (id: string) => boolean;
  readonly onWebLinkClick?: (url: URL) => boolean;
  /** Open work item search; its button sits beyond the leftmost pill. */
  readonly onSearch?: (trigger: HTMLElement) => void;
}) {
  const names = useMemo(() => new AgentNames(), [pills]);
  return <>
    <WorkItemStrip decisions={decisions} decisionCount={decisionCount} pills={pills} folded={folded} fetchFailed={fetchFailed} onOpen={onOpen} onShown={onShown} mentioned={mentioned} onSearch={onSearch} />
    {openId !== undefined && <WorkItemSheet key={`${openId}\n${openStep ?? ''}`} id={openId} pills={pills} transport={transport}
      names={names} onClose={onClose} onInsert={onInsert} onWebLinkClick={onWebLinkClick} focusStep={openStep} />}
  </>;
}
