import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { formatVisibleIds } from './activityPresentation';
import { stripProvenanceMarkup } from './displayText';
import type { WorkItemSummary } from './types';
import { isWorkItemId } from './workItemId';
import { planStepMatching } from './workItemPlan';
import { workItemBaseState, type WorkItemPills } from './workItemPills';
import { WorkItemSearchUnsupported, type WorkItemSearchTransport } from './workItemPillsTransport';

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

type Found =
  | { readonly status: 'idle' }
  | { readonly status: 'looking' }
  | { readonly status: 'failed' }
  | { readonly status: 'found'; readonly items: readonly WorkItemSummary[]; readonly local: boolean };

/**
 * One way into the viewer: find a work item the reader can read by words in its title or
 * steps, an issue or pull request number, or its ID. On Gateways without search, the work
 * items this page already has are searched instead.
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
  const [searched, setFound] = useState<Found>({ status: 'idle' });
  const [unsupported, setUnsupported] = useState(!transport.searchWorkItems);
  const input = useRef<HTMLInputElement>(null);
  const sheet = useRef<HTMLElement>(null);
  const titleId = useId();
  const trimmed = query.trim();

  useLayoutEffect(() => { input.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Results are read again when any work item changes, since an item can enter or leave them.
  const [changed, setChanged] = useState(0);
  useEffect(() => pills.watchSearch(() => setChanged(value => value + 1)), [pills]);
  const local = useMemo(() => trimmed ? snapshot.map(pill => pill.summary).filter(item => matchesLocally(item, trimmed)) : [],
    [snapshot, trimmed]);
  useEffect(() => {
    if (!trimmed || unsupported || !transport.searchWorkItems) { setFound({ status: 'idle' }); return; }
    const controller = new AbortController();
    setFound(previous => previous.status === 'found' ? previous : { status: 'looking' });
    const timer = setTimeout(() => {
      transport.searchWorkItems!(trimmed, controller.signal).then(items => {
        if (!controller.signal.aborted) setFound({ status: 'found', items, local: false });
      }, (error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof WorkItemSearchUnsupported) setUnsupported(true);
        else setFound({ status: 'failed' });
      });
    }, SEARCH_SETTLE_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [trimmed, unsupported, transport, changed]);
  const found: Found = !trimmed ? { status: 'idle' } : unsupported ? { status: 'found', items: local, local: true } : searched;

  const exactId = isWorkItemId(trimmed) ? trimmed : undefined;
  const items = found.status === 'found' ? found.items : [];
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
        {trimmed && unsupported && <p className="tb-chat-work-note">Searching the work items in this conversation.</p>}
        {exactId && !items.some(item => item.id === exactId) && <button type="button" className="tb-chat-work-search-result"
          onClick={() => onOpen(exactId, undefined)}>
          <span className="tb-chat-work-search-title">Open {formatVisibleIds(exactId)}</span>
        </button>}
        {found.status === 'looking' && <p className="tb-chat-work-note" role="status">Looking…</p>}
        {found.status === 'failed' && <p className="tb-chat-work-box">The search could not be made. Try again in a moment.</p>}
        {found.status === 'found' && !items.length && !exactId &&
          <p className="tb-chat-work-note">No work item you can read matches “{trimmed}”.</p>}
        {found.status === 'found' && items.length > 0 && <>
          <p className="tb-chat-work-note">{items.length} work {items.length === 1 ? 'item matches' : 'items match'} “{trimmed}”</p>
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
      </div>
    </section>
  </div>;
}
