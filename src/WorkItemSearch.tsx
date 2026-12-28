import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { formatVisibleIds } from './activityPresentation';
import { stripProvenanceMarkup } from './displayText';
import type { WorkItemSummary } from './types';
import { isWorkItemId } from './workItemId';
import { planStepMatching } from './workItemPlan';
import { workItemBaseState, type WorkItemPills } from './workItemPills';
import { WorkItemSearchUnsupported, type WorkItemPage, type WorkItemSearchTransport } from './workItemPillsTransport';

const plain = (value: string): string => formatVisibleIds(stripProvenanceMarkup(value)).replace(/\s+/g, ' ').trim();
const SEARCH_SETTLE_MS = 250;

const STATE_WORDS: Readonly<Record<string, string>> = {
  'not-started': 'Not started', held: 'Assigned', working: 'Working now', 'between-hands': 'Between hands', done: 'Closed',
  failed: 'Failed', shelved: 'Shelved', waiting: 'Waiting', you: 'Waiting on you',
};

/** Words of the search in the item's title, ID or plan steps. */
function matchesLocally(item: WorkItemSummary, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const text = [item.title, item.id, ...(item.plan?.steps.map(step => step.title) ?? [])].join(' ').toLowerCase();
  return words.every(word => text.includes(word));
}

/** Pages read for one query: the shown results always belong to the query in the field. */
interface Results {
  /** Mode, query and change generation the pages were read for. */
  readonly key: string;
  readonly query: string;
  readonly pages: readonly WorkItemPage[];
  readonly failed: boolean;
}

/** Newest first, each item once. */
function pageItems(pages: readonly WorkItemPage[]): WorkItemSummary[] {
  const seen = new Set<string>();
  return pages.flatMap(page => [...page.items].reverse()).filter(item => !seen.has(item.id) && Boolean(seen.add(item.id)));
}

/**
 * One way into the viewer: find a work item the reader can read by words in its title or
 * steps, an issue or pull request number, or its ID. On Gateways without search, the work
 * items the reader can read are read a page at a time and matched here.
 */
export function WorkItemSearch({ pills, transport, query, onQuery, onOpen, onClose }: {
  readonly pills: WorkItemPills;
  readonly transport: Partial<WorkItemSearchTransport>;
  readonly query: string;
  readonly onQuery: (query: string) => void;
  readonly onOpen: (id: string, step: string | undefined) => void;
  readonly onClose: () => void;
}) {
  const snapshot = useSyncExternalStore(pills.subscribe, pills.getSnapshot, pills.getSnapshot);
  const [local, setLocal] = useState(!transport.searchWorkItems);
  const input = useRef<HTMLInputElement>(null);
  const sheet = useRef<HTMLElement>(null);
  const titleId = useId();
  const trimmed = query.trim();

  useLayoutEffect(() => { input.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') { event.preventDefault(); onClose(); return; }
      // Keyboard focus stays in search while it is open.
      if (event.key !== 'Tab' || !sheet.current) return;
      const stops = [...sheet.current.querySelectorAll<HTMLElement>('button:not(:disabled), input, [tabindex="0"]')];
      const index = stops.indexOf(document.activeElement as HTMLElement);
      const next = stops[(index + (event.shiftKey ? -1 : 1) + stops.length) % stops.length];
      event.preventDefault();
      next?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Results are read again when any work item changes, since an item can enter or leave them.
  const [changed, setChanged] = useState(0);
  useEffect(() => pills.watchSearch(() => setChanged(value => value + 1)), [pills]);
  // How many pages the reader has asked for; a new query starts again at one.
  const [wanted, setWanted] = useState(1);
  useEffect(() => { setWanted(1); }, [trimmed, local]);
  const [results, setResults] = useState<Results>();
  // A failed read is tried again, for the same page, when the reader asks.
  const [retry, setRetry] = useState(0);
  const tryAgain = () => {
    // Shown as looking again while the same page is read once more.
    if (latest.current?.failed) { latest.current = { ...latest.current, failed: false }; setResults(latest.current); }
    setRetry(value => value + 1);
  };
  const latest = useRef<Results | undefined>(undefined);
  const key = `${local ? 'local' : 'search'}\n${trimmed}\n${changed}`;
  useEffect(() => {
    if (!trimmed) return;
    // Pages already read for this query stay; a retry continues from the page that failed.
    const have = latest.current?.key === key ? latest.current.pages : [];
    if (have.length >= wanted || (have.length && !have[have.length - 1].older)) return;
    const read = local ? transport.listWorkItems : transport.searchWorkItems;
    if (!read) return;
    const controller = new AbortController();
    const publish = (next: Results) => { latest.current = next; setResults(next); };
    // Typing and bursts of changes settle first; an older page the reader asked for is read at once.
    const timer = setTimeout(async () => {
      const pages = [...have];
      try {
        while (pages.length < wanted) {
          const before = pages[pages.length - 1]?.older;
          if (pages.length && !before) break;
          const page = local ? await transport.listWorkItems!(before, controller.signal)
            : await transport.searchWorkItems!(trimmed, before, controller.signal);
          if (controller.signal.aborted) return;
          pages.push(page);
        }
        publish({ key, query: trimmed, pages, failed: false });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof WorkItemSearchUnsupported) { setLocal(true); return; }
        publish({ key, query: trimmed, pages, failed: true });
      }
    }, have.length ? 0 : SEARCH_SETTLE_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [key, trimmed, local, wanted, transport, retry]);

  // Only results read for the query in the field are shown or opened.
  const current = results && results.query === trimmed && results.key.startsWith(local ? 'local\n' : 'search\n') ? results : undefined;
  const items = useMemo(() => {
    if (!trimmed || !current) return local && trimmed ? snapshot.map(pill => pill.summary).filter(item => matchesLocally(item, trimmed)) : [];
    const read = pageItems(current.pages);
    if (!local) return read;
    const seen = new Set<string>();
    return [...snapshot.map(pill => pill.summary), ...read]
      .filter(item => matchesLocally(item, trimmed) && !seen.has(item.id) && Boolean(seen.add(item.id)));
  }, [current, local, snapshot, trimmed]);
  const last = current?.pages[current.pages.length - 1];
  const older = last?.older;
  const failed = Boolean(current?.failed);
  const loadingOlder = Boolean(current && !failed && current.key === key && wanted > current.pages.length && older);
  const incomplete = Boolean(older || current?.pages.some(page => page.partial));
  // A first page being read, including again after a failure.
  const firstPending = Boolean(current && !failed && current.key === key && !current.pages.length);
  const looking = Boolean(trimmed && (!current || firstPending) && !(local && !transport.listWorkItems));

  const exactId = isWorkItemId(trimmed) ? trimmed : undefined;
  const states = new Map(snapshot.map(pill => [pill.id, pill.state]));
  const open = (item: WorkItemSummary) => onOpen(item.id, planStepMatching(item.plan, trimmed)?.id);

  return <div className="tb-chat-work-items tb-chat-work-layer tb-chat-work-viewer-layer">
    <button type="button" className="tb-chat-work-scrim" aria-label="Close search" tabIndex={-1} onClick={onClose} />
    <section ref={sheet} className="tb-chat-work-sheet tb-chat-work-viewer tb-chat-work-search" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <button type="button" className="tb-chat-modal-close" aria-label="Close search" onClick={onClose}>×</button>
      <header className="tb-chat-work-search-head">
        <h2 id={titleId}>Find a work item</h2>
        <form className="tb-chat-work-search-field" role="search" onSubmit={(event) => {
          event.preventDefault();
          if (exactId) onOpen(exactId, undefined);
          else if (items[0]) open(items[0]);
        }}>
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.5 15.5 20.5 20.5" /></svg>
          <input ref={input} type="search" value={query} onChange={(event) => onQuery(event.target.value)}
            autoComplete="off" autoCapitalize="off" spellCheck={false} enterKeyHint="search"
            placeholder="A phrase, #128, or a work item ID" aria-label="Search work items" />
        </form>
      </header>
      <div className="tb-chat-work-sheet-scroll tb-chat-work-search-body" aria-live="polite">
        {!trimmed && <p className="tb-chat-work-note">Search the work you can read by a phrase, an issue or pull request number, or a work item ID.</p>}
        {trimmed && local && <p className="tb-chat-work-note">This Gateway cannot search, so the work items you can read are matched here, newest first.</p>}
        {exactId && !items.some(item => item.id === exactId) && <button type="button" className="tb-chat-work-search-result"
          onClick={() => onOpen(exactId, undefined)}>
          <span className="tb-chat-work-search-title">Open {formatVisibleIds(exactId)}</span>
        </button>}
        {looking && <p className="tb-chat-work-note" role="status">Looking…</p>}
        {failed && !current?.pages.length && <p className="tb-chat-work-box">The search could not be made.{' '}
          <button type="button" onClick={tryAgain}>Try again</button></p>}
        {current && !failed && !firstPending && !items.length && !exactId && <p className="tb-chat-work-note">{incomplete
          ? `No match for “${trimmed}” yet.` : `No work item you can read matches “${trimmed}”.`}</p>}
        {items.length > 0 && <>
          <p className="tb-chat-work-note">{incomplete
            ? `${items.length} work ${items.length === 1 ? 'item matches' : 'items match'} “${trimmed}” so far`
            : `${items.length} work ${items.length === 1 ? 'item matches' : 'items match'} “${trimmed}”`}</p>
          <ul className="tb-chat-work-search-results">
            {items.map(item => {
              const state = states.get(item.id) ?? workItemBaseState(item);
              const step = planStepMatching(item.plan, trimmed);
              const n = step && item.plan ? item.plan.steps.indexOf(step) + 1 : 0;
              return <li key={item.id}>
                <button type="button" className="tb-chat-work-search-result" data-work-item={item.id} data-state={state}
                  onClick={() => onOpen(item.id, undefined)}>
                  <span className="tb-chat-work-search-title">{plain(item.title)}</span>
                  <span className="tb-chat-work-search-meta">{STATE_WORDS[state]} · {formatVisibleIds(item.id)}</span>
                </button>
                {step && item.plan && <button type="button" className="tb-chat-work-search-step" data-plan-step={step.id}
                  onClick={() => open(item)}>
                  <span className="tb-chat-work-search-meta">Step {n} of {item.plan.steps.length}</span>
                  <span>{plain(step.title)}</span>
                </button>}
              </li>;
            })}
          </ul>
        </>}
        {failed && Boolean(current?.pages.length) && <p className="tb-chat-work-box" role="alert">Older {local ? 'work items' : 'matches'} could not be read.</p>}
        {current && older && <button type="button" className="tb-chat-work-search-more" disabled={loadingOlder}
          onClick={() => {
            if (failed) tryAgain();
            else setWanted(current.pages.length + 1);
          }}>{loadingOlder ? 'Looking…' : failed ? 'Try again' : local ? 'Look through older work items' : 'Show older matches'}</button>}
      </div>
    </section>
  </div>;
}
