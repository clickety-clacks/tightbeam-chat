import { nextWorkItemActivityGeneration } from './workItemActivity';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from 'react';
import { formatVisibleIds } from './activityPresentation';
import { stripProvenanceMarkup } from './displayText';
import {
  AgentNames, foundState, readWorkItemSheet, type WorkItemBreathing, type WorkItemCards,
  type WorkItemSheetData, type WorkItemSheetTransport, type WorkItemViewTransport, type WorkItemWait,
} from './workItemChain';
import { workItemBaseState, type WorkItemPill, type WorkItemPills, type WorkItemPillState } from './workItemPills';
import { isWorkItemId } from './workItemId';
import { orderByMention } from './workItemMentions';
import type { WorkItemCloseReason, WorkItemPlan, WorkItemSummary } from './types';
import { WorkItemSheetLive, type WorkItemSheetLiveReads, type WorkItemSheetLiveView } from './workItemSheetLive';
import { WorkItemView, type AgentChatLink } from './WorkItemView';
import { ViewIcon } from './workItemGlyphs';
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

const Pill = memo(function Pill({ pill, open, onOpen, register }: {
  readonly pill: WorkItemPill;
  /** Its work item is the one open above the strip. */
  readonly open: boolean;
  readonly onOpen: (id: string, trigger: HTMLElement) => void;
  readonly register: (id: string, element: HTMLElement | null) => void;
}) {
  const ref = useCallback((element: HTMLButtonElement | null) => { register(pill.id, element); }, [pill.id, register]);
  const text = stateText(pill.state, pill.stale, pill.summary);
  const full = plain(pill.title);
  return <button type="button" ref={ref} className={`tb-chat-work-pill${pill.stale ? ' tb-chat-work-pill-stale' : ''}`}
    data-state={pill.state} data-work-item={pill.id} title={full} aria-pressed={open}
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
export function WorkItemStrip({ pills, folded, fetchFailed, onOpen, onShown, mentioned = NO_MENTIONS, decisions, decisionCount = 0, onSearch, openId }: {
  /** The work item open above the strip; its pill is shown pressed. */
  readonly openId?: string;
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
      {ordered.map((pill) => <Pill key={pill.id} pill={pill} open={pill.id === openId} onOpen={onOpen} register={register} />)}
      {onSearch && <span ref={spacer} className="tb-chat-work-strip-spacer" aria-hidden="true" />}
    </div>}
  </div>;
}

const endings: Readonly<Partial<Record<WorkItemPillState, string>>> = {
  'not-started': 'Work tracked on a separate item doesn’t affect this status.',
  'between-hands': 'It was started and no agent has it now.',
  failed: 'Ended without being done.', shelved: 'Put aside on purpose.',
};

type SheetState = { readonly status: 'looking' } | { readonly status: 'failed' } | { readonly status: 'gone' }
  | { readonly status: 'ready'; readonly data: WorkItemSheetData } | { readonly status: 'updated' };

type SheetReads = WorkItemSheetTransport & Partial<WorkItemSheetLiveReads> & Partial<WorkItemViewTransport>;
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

/** Agents the view names: those a plan names, the item's owner and whoever holds its cards. Each is named once rather than shown by key. */
function namedSessions(plan: WorkItemPlan | undefined, data: Pick<WorkItemSheetData, 'cards' | 'owner'> | undefined): readonly string[] {
  const keys = new Set<string>();
  if (plan?.updatedBySession) keys.add(plan.updatedBySession);
  for (const step of plan?.steps ?? []) {
    if (step.updatedBySession) keys.add(step.updatedBySession);
    for (const key of step.sessionKeys) keys.add(key);
    for (const row of step.confirmations) if (row.bySession) keys.add(row.bySession);
  }
  if (data?.owner) keys.add(data.owner);
  for (const card of data?.cards ?? []) if (card.holderKey) keys.add(card.holderKey);
  return [...keys];
}

/**
 * The work item view and the reads that keep it current. Embedded in Chat it fills the
 * conversation above the strip, which stays in reach, and the reader returns to the chat
 * with its x; standalone it is the page itself. Both are this one component. Everything here
 * is read only because the reader opened this one item, selected something in it, or because
 * a notice named a record it shows.
 */
export function WorkItemSheet({ id, pills, transport, names, onClose, onInsert, onWebLinkClick, agentChat, focusStep, standalone = false, fullScreen = false }: {
  readonly id: string;
  readonly pills: WorkItemPills;
  readonly transport: SheetReads;
  readonly names: AgentNames;
  /** Absent on the standalone page, which has nothing to return to. */
  readonly onClose?: () => void;
  readonly onInsert?: (id: string) => boolean;
  readonly onWebLinkClick?: (url: URL) => boolean;
  /** Where an agent's own chat opens from here. */
  readonly agentChat?: (sessionKey: string) => AgentChatLink | undefined;
  /** A plan step to open the view at. */
  readonly focusStep?: string;
  readonly standalone?: boolean;
  readonly fullScreen?: boolean;
}) {
  const snapshot = useSyncExternalStore(pills.subscribe, pills.getSnapshot, pills.getSnapshot);
  const pill = snapshot.find((row) => row.id === id);
  const [state, setState] = useState<SheetState>({ status: 'looking' });
  const [attempt, setAttempt] = useState(0);
  const [copyFeedback, setCopyFeedback] = useState<{ status: 'copied' | 'unavailable' }>();
  const [now, setNow] = useState(() => Date.now());
  const titleId = useId();
  // Open work stays current from notices while the dialog is open, when the connection can carry its subscriptions.
  const [live, setLive] = useState<WorkItemSheetLive>();
  const liveView = useSyncExternalStore(live?.subscribe ?? noLive, live?.getSnapshot ?? (() => NO_LIVE), live?.getSnapshot ?? (() => NO_LIVE));
  // The latest item read that carries the plan: the item read itself, not the card roster.
  const [planSeen, setPlanSeen] = useState<WorkItemSummary>();
  // A read whose item ended while it was shown: its details stay dropped if the item reopens.
  const [spent, setSpent] = useState<WorkItemSheetData>();
  // Once a read says the reader can no longer see the item, nothing read before may show its plan again.
  const unavailable = useRef(false);
  const readOrder = useRef({ issued: 0, applied: 0 });
  const notePlan = useCallback((summary: WorkItemSummary) => {
    if (summary.id !== id || unavailable.current) return;
    setPlanSeen(previous => !previous || summary.rowVersion >= previous.rowVersion ? summary : previous);
  }, [id]);
  const [, setNamed] = useState(0);
  // Changes may have gone unheard since the item was last read: the connection was lost, or one
  // of this view's own later reads failed. A read that answers with the item while the connection
  // is up ends that, whether it is this view's or the strip's for its pill.
  const [missed, setMissed] = useState(false);
  const gaps = useRef(0);
  // Nothing read for one reader, or through one service, is shown to the next: the view starts over.
  const [reader, setReader] = useState({ pills, transport });
  if (reader.pills !== pills || reader.transport !== transport) {
    setReader({ pills, transport });
    setState({ status: 'looking' });
    setLive(undefined);
    setPlanSeen(undefined);
    setSpent(undefined);
    setMissed(false);
  }

  // Every opening reads the item: finished work too, whose agents and assignments its chain draws.
  useEffect(() => {
    const controller = new AbortController();
    setState({ status: 'looking' });
    setMissed(false);
    const stopGaps = pills.onGap(() => { gaps.current += 1; setMissed(true); });
    const stopReads = pills.onRead(read => { if (read === id) setMissed(pills.feedLost()); });
    const reads = liveReads(transport);
    let sheetLive: WorkItemSheetLive | undefined;
    let handle: ReturnType<WorkItemPills['openSheet']> | undefined;
    let stopSessions: (() => void) | undefined;
    /** The bounded opening and recovery read. A visible cycle reuses facts covered by notices. */
    const readSheet = (again: boolean, stop?: AbortSignal) => {
      // An answer older than one already shown, or than a read that found the item gone, never replaces it.
      const order = ++readOrder.current.issued;
      const seen = pills.changesSeen(id);
      const gap = gaps.current;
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
        if (again && tracked?.failed()) { setMissed(true); sheetLive?.readFailed(startedIn); return; }
        if (order < readOrder.current.applied) return;
        readOrder.current.applied = order;
        setNow(Date.now());
        // A read that began before the connection was lost cannot say what changed after it, and
        // one made while it is down is followed by nothing: both leave what is shown as last read.
        if (data && gap === gaps.current) setMissed(pills.feedLost());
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
        // A later read that fails keeps what is shown, as last read, and is tried again on the next cycle.
        if (again) { setMissed(true); sheetLive?.readFailed(startedIn); }
        else setState({ status: 'failed' });
      });
    };
    if (reads && pills.sheetSupported()) {
      sheetLive = new WorkItemSheetLive({ id, reads, names,
        onItem: (summary, seen) => { pills.acceptItem(summary, seen); notePlan(summary); },
        onItemRead: () => setMissed(false),
        onItemUnread: () => setMissed(true),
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
      stopGaps();
      stopReads();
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
  // The plan rides on every item read this dialog already makes: the pill, the sheet's own
  // read and live item updates. The newest of them wins. Gateways without plans send none.
  const sheetItem = state.status === 'ready' ? (liveView.data ?? state.data).item : undefined;
  const plan = state.status === 'gone' ? undefined : [pill?.summary, sheetItem, planSeen].reduce<WorkItemSummary | undefined>((best, row) =>
    row && row.id === id && (!best || row.rowVersion > best.rowVersion) ? row : best, undefined)?.plan;
  const shownData = state.status === 'ready' ? liveView.data ?? state.data : undefined;
  const planKeys = namedSessions(plan, shownData).filter(key => !names.get(key)).join('\n');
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
  const kept = tap && tap !== spent && item && tap.item.state === item.state && (sameHolders || live) ? tap : undefined;
  // With live updates, a holder who left drops out, and one who joined is counted
  // until the view can read what they do.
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
  const currentGroups = useMemo(() => data?.groups.flatMap(group => {
    const steps = group.steps.filter(step =>
      step.kind !== 'running' || step.turnSeq === undefined ||
        (!pill?.endedTurns?.has(step.turnSeq) && !pill?.lapsedTurns?.has(step.turnSeq)));
    return steps.length ? [{ ...group, steps }] : [];
  }) ?? [], [data, pill?.endedTurns, pill?.lapsedTurns]);
  // Work that ended while it was shown keeps its drawing, who held what, and says nothing
  // more of what its agents are doing.
  const ended = tap && !data && item && item.state !== 'open';
  const drawn = useMemo(() => data ? { ...data, groups: currentGroups }
    : ended ? { ...tap, item, groups: [], questions: [], moreHolders: 0 } : undefined, [data, currentGroups, ended, tap, item]);
  useLayoutEffect(() => {
    if (tap && !drawn) setState({ status: 'updated' });
    else if (ended && tap !== spent) setSpent(tap);
  }, [tap, drawn, ended, spent]);
  const base = item && item !== summary ? workItemBaseState(item, pill?.endedTurns) : pill?.state ?? 'held';
  const found = data && foundState({ ...data, groups: currentGroups });
  // A turn the strip confirmed running outranks a wait the view read earlier.
  const shown: WorkItemPillState = (live && found !== 'you' && item?.state === 'open' && pill?.state === 'working' ? 'working' : found) ??
    (item?.state === 'open' && pill?.batchActive ? 'working' : base);
  const ending = base === 'done' ? `${stateText(base, false, item)}.` : item && endings[base];
  const canUseId = state.status !== 'gone' && item && isWorkItemId(id);
  const shortId = formatVisibleIds(id);
  const copied = copyFeedback?.status === 'copied';
  const page = `/work-items/${encodeURIComponent(id)}`;
  const toPage = onWebLinkClick ? (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (onWebLinkClick(new URL(event.currentTarget.href))) event.preventDefault();
  } : undefined;
  // The item's ID is one action wherever it is written: the page of its own from Chat, Copy ID on that page.
  const idAction = (className: string, text: string) => standalone
    ? <button type="button" className={className} title="Copy ID" onClick={() => { void copyId(); }}>
      {copied ? <><ViewIcon name="done" /> Copied</> : text}</button>
    : <a className={className} href={page} target="_blank" rel="noreferrer noopener" onClick={toPage}>{text}</a>;
  const view = <WorkItemView id={id} titleId={titleId} item={state.status === 'gone' ? undefined : item} plan={plan}
    shown={shown} stateWords={stateText(shown, pill?.stale === true && !data, item)}
    stateIcon={<svg className="tb-chat-wi-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">{paths[shown]}</svg>}
    status={state.status} data={drawn} ending={ending ? `${ending}${item?.failReason ? ` ${plain(item.failReason)}` : ''}` : undefined}
    names={names} now={now} transport={transport} focusStep={focusStep}
    // Either says so: the strip for its pill, or this view for what it read and could not read again.
    evidencePast={pill?.gap === true || missed} evidenceReread={pill !== undefined || live !== undefined}
    idControl={canUseId ? <>{idAction('tb-chat-wi-id', standalone ? `${shortId} · Copy ID` : shortId)}
      {standalone && <span className="tb-chat-wi-sr" role="status">{copied ? 'Copied' : ''}</span>}</> : undefined}
    fullId={canUseId ? idAction('tb-chat-wi-fullid', id) : undefined}
    idNotice={canUseId && copyFeedback?.status === 'unavailable'
      ? <p className="tb-chat-wi-notice" role="status">Select the work item ID to copy it. <code>{id}</code></p> : undefined}
    onInsert={canUseId && onInsert ? () => { if (!onInsert(id)) setCopyFeedback({ status: 'unavailable' }); } : undefined}
    onRetry={() => setAttempt(value => value + 1)} onClose={onClose} fullScreen={fullScreen} agentChat={agentChat} followAgent={live?.follow} onWebLinkClick={onWebLinkClick} />;
  return <div className={`tb-chat-work-items ${standalone ? 'tb-chat-wi-standalone' : 'tb-chat-wi-layer'}`}>{view}</div>;
}

/** Strip and sheet together, for one opened conversation. */
export function WorkItems({ pills, transport, folded, fetchFailed, onShown, openId, openStep, onOpen, onClose, onInsert, mentioned, decisions, decisionCount, onSearch, onWebLinkClick, agentChat, fullScreen }: {
  readonly agentChat?: (sessionKey: string) => AgentChatLink | undefined;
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
  readonly fullScreen?: boolean;
  readonly onOpen: (id: string, trigger: HTMLElement) => void;
  readonly onClose: () => void;
  readonly onInsert?: (id: string) => boolean;
  readonly onWebLinkClick?: (url: URL) => boolean;
  /** Open work item search; its button sits beyond the leftmost pill. */
  readonly onSearch?: (trigger: HTMLElement) => void;
}) {
  const names = useMemo(() => new AgentNames(), [pills]);
  return <>
    <WorkItemStrip decisions={decisions} decisionCount={decisionCount} pills={pills} folded={folded} fetchFailed={fetchFailed} onOpen={onOpen} onShown={onShown} mentioned={mentioned} onSearch={onSearch} openId={openId} />
    {openId !== undefined && <WorkItemSheet key={`${openId}\n${openStep ?? ''}`} id={openId} pills={pills} transport={transport}
      names={names} onClose={onClose} onInsert={onInsert} onWebLinkClick={onWebLinkClick} agentChat={agentChat} focusStep={openStep} fullScreen={fullScreen} />}
  </>;
}
