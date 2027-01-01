import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import type { ConnectionDetailRow } from '../../src';
import { canonicalGateway } from '../../src/gatewayOrigin';
import { loadConfiguredChatTarget, type ChatTarget } from '../entry';
import { ChatPane, type ChatObserver } from './ChatPane';
import { advanceSharedMarker, fetchDecisionPills, type DecisionPill, fetchEndedTurns, fetchMarkers, fetchMessagesAfter, fetchSequences, followChanges, type FeedEvent } from './feed';
import { MakerLogo, harnessMaker } from './MakerLogo';
import { acceptPrompt, advanceWatermark, notePrompt, applyMarker, applyMessage, dismiss, emptyReplies, failPrompt, hasUnread, isWaiting,
  endTurn, knownPromptTurns, markSeen, pruneReplies, repliesOrder, type RepliesState } from './replies';
import { agentCaption, agentTree, applySessionChange, fetchRoster, nameMatches, type TunerAgent } from './roster';
import { defaultUi, readRecent, readReplies, readRoster, readUi, storageScope, writeRecent, writeReplies, writeRoster, writeUi,
  type SectionName, type UiState } from './storage';

const RECENT_LIMIT = 10;
const NARROW_QUERY = '(max-width: 760px)';

function selectedFromLocation(): string | undefined {
  const values = new URLSearchParams(window.location.search).getAll('session');
  return values.length === 1 && values[0].trim() ? values[0] : undefined;
}

/** The session a web link names when it is a Tuner link of this Chat: same origin, path /tuner. */
function tunerLinkSession(url: URL): string | undefined {
  if (url.origin !== window.location.origin || url.pathname !== '/tuner') return undefined;
  const values = url.searchParams.getAll('session');
  return values.length === 1 && values[0].trim() ? values[0] : undefined;
}

/** The link's `gateway` when it names one other than the Gateway this Chat is configured with. */
function otherGateway(params: URLSearchParams, configured: string): string | undefined {
  const values = params.getAll('gateway');
  const other = values.find(value => canonicalGateway(value) !== configured);
  return other === undefined ? undefined : canonicalGateway(other) ?? other;
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const update = () => setMatches(list.matches);
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);
  return matches;
}

/** Loads the Chat service's configured identity, then shows Tuner for it. */
export function TunerApp() {
  const [config, setConfig] = useState<{ target?: ChatTarget; error?: string }>({});
  useEffect(() => {
    const controller = new AbortController();
    loadConfiguredChatTarget(fetch, controller.signal).then(target => setConfig({ target }),
      (error: unknown) => setConfig({ error: error instanceof Error ? error.message : 'The Chat configuration could not be loaded.' }));
    return () => controller.abort();
  }, []);
  if (config.error) return <main className="tuner-state" role="alert"><p>Tuner could not start.</p><p>{config.error}</p></main>;
  if (!config.target) return <main className="tuner-state" aria-busy="true"><span className="tuner-spinner" aria-label="Loading" /></main>;
  return <Tuner configured={config.target} />;
}

function Tuner({ configured }: { readonly configured: ChatTarget }) {
  const scope = storageScope(configured.gateway, configured.principalKey);
  const store = window.localStorage;
  const narrow = useMediaQuery(NARROW_QUERY);
  const [ui, setUi] = useState<UiState>(() => readUi(store) ?? defaultUi);
  const [selected, setSelected] = useState<string | undefined>(selectedFromLocation);
  const [drawerOpen, setDrawerOpen] = useState(() => !selectedFromLocation());
  const [cachedRoster] = useState(() => readRoster(store, scope));
  const [agents, setAgents] = useState<readonly TunerAgent[]>(() => cachedRoster?.agents ?? []);
  const [incompleteCount, setIncompleteCount] = useState(() => cachedRoster?.incompleteCount ?? 0);
  const [loading, setLoading] = useState(true);
  // Whether a list has been shown yet, from storage or the server; until then Spotlight shows loading.
  const [listKnown, setListKnown] = useState(() => Boolean(cachedRoster));
  const [rosterError, setRosterError] = useState<string>();
  const [errorOpen, setErrorOpen] = useState(false);
  const [recent, setRecent] = useState<readonly string[]>(() => readRecent(store, scope) ?? []);
  const [replies, setReplies] = useState<RepliesState>(() => readReplies(store, scope) ?? emptyReplies());
  const [decisionPills, setDecisionPills] = useState<ReadonlyMap<string, DecisionPill>>(new Map());
  const [query, setQuery] = useState('');
  const [spotlightOpen, setSpotlightOpen] = useState(() => !selectedFromLocation() && !window.matchMedia(NARROW_QUERY).matches);
  const [archetypeMenuOpen, setArchetypeMenuOpen] = useState(false);
  // What the page says about its link: a Gateway other than this Chat's, an agent no longer active.
  const [linkGateway, setLinkGateway] = useState(() => otherGateway(new URLSearchParams(window.location.search), configured.gateway));
  const [inactive, setInactive] = useState<string>();
  const filterInput = useRef<HTMLInputElement>(null);
  const repliesRef = useRef(replies);
  repliesRef.current = replies;
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const recentRef = useRef(recent);
  recentRef.current = recent;
  // The conversation this browser shows right now; its replies are read as they arrive.
  const shown = selected && document.visibilityState === 'visible' && (!narrow || !drawerOpen) ? selected : undefined;
  const shownRef = useRef(shown);
  shownRef.current = shown;

  useEffect(() => writeUi(store, ui), [store, ui]);
  useEffect(() => writeRecent(store, scope, recent), [store, recent, scope]);
  useEffect(() => {
    const timer = setTimeout(() => writeReplies(store, scope, replies), 200);
    return () => clearTimeout(timer);
  }, [store, replies, scope]);
  useEffect(() => { if (listKnown) writeRoster(store, scope, { agents, incompleteCount }); }, [store, agents, incompleteCount, listKnown, scope]);

  const updateReplies = useCallback((change: (state: RepliesState) => RepliesState) => setReplies(state => change(state)), []);

  // An agent that is retired, or missing from a fresh list, closes its conversation if it is on screen.
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const closeIfShowing = useCallback((key: string) => {
    if (selectedRef.current !== key) return;
    selectedRef.current = undefined;
    setSelected(undefined);
    setInactive(agentsRef.current.find(agent => agent.sessionKey === key)?.displayName ?? key);
    if (window.matchMedia(NARROW_QUERY).matches) setDrawerOpen(true);
    if (selectedFromLocation() !== undefined) {
      const url = new URL(window.location.href);
      url.search = '';
      window.history.replaceState(null, '', url);
    }
  }, []);

  // The agent list: the cached copy shows at once and every read replaces it.
  const rosterRead = useRef<AbortController | undefined>(undefined);
  const refreshRoster = useCallback(() => {
    rosterRead.current?.abort();
    const controller = new AbortController();
    rosterRead.current = controller;
    setLoading(true);
    fetchRoster(configured.gateway, controller.signal).then(roster => {
      if (controller.signal.aborted) return;
      setAgents(roster.agents);
      setIncompleteCount(roster.incompleteCount);
      setListKnown(true);
      // Nothing is kept for agents that have left the list.
      const listed = new Set(roster.agents.map(agent => agent.sessionKey));
      setReplies(state => pruneReplies(state, listed));
      setRecent(list => list.every(key => listed.has(key)) ? list : list.filter(key => listed.has(key)));
      if (selectedRef.current && !listed.has(selectedRef.current)) closeIfShowing(selectedRef.current);
      setRosterError(undefined);
      setLoading(false);
    }, (error: unknown) => {
      if (controller.signal.aborted) return;
      setRosterError(error instanceof Error ? error.message : String(error));
      setLoading(false);
    });
  }, [configured.gateway, closeIfShowing]);
  useEffect(() => { refreshRoster(); return () => rosterRead.current?.abort(); }, [refreshRoster]);

  // Catch up after the change connection (re)opens. Each conversation's newest message number says
  // which ones moved since this browser last saw them; only those are read, and each only back to the
  // last message seen, so the work follows what happened while the page was away, not the org's size.
  // Once it finishes, messages seen live move the marks too, so a reload does not read them again; a
  // gap in the change connection reopens it, and the next catch-up reads whatever was missed.
  // A conversation whose read failed stays behind: live messages do not move its mark until a later
  // catch-up reads it in full. Without the message numbers, no mark moves live.
  const caughtUp = useRef(0);
  const behind = useRef<ReadonlySet<string>>(new Set());
  const connection = useRef(0);
  const catchUp = useCallback(async (generation: number) => {
    const gateway = configured.gateway;
    const user = configured.principalKey;
    try {
      const markers = await fetchMarkers(gateway);
      updateReplies(state => markers.reduce((next, marker) => applyMarker(next, marker, user), state));
    } catch { /* Markers stay as last known. */ }
    let sequences: Record<string, number> | undefined;
    try { sequences = await fetchSequences(gateway); } catch { /* Read the waiting conversations below instead. */ }
    const state = repliesRef.current;
    const listed = new Set(agentsRef.current.map(agent => agent.sessionKey));
    const inList = (key: string) => listed.size === 0 || listed.has(key);
    // The first visit only records where every conversation stands.
    if (sequences && !state.watermarks) {
      updateReplies(next => ({ ...next, watermarks: { ...sequences } }));
      if (connection.current === generation) { behind.current = new Set(); caughtUp.current = generation; }
      return;
    }
    // A prompt sent while its agent was busy is first seen without its turn, which is only known once
    // that turn starts; its conversation is read again from the prompt until the turn is known.
    const readFrom: Record<string, number> = {};
    for (const prompt of Object.values(state.pending)) {
      if (prompt.turnSeq !== undefined || prompt.promptSeq === undefined) continue;
      readFrom[prompt.sessionKey] = Math.min(readFrom[prompt.sessionKey] ?? Infinity, prompt.promptSeq - 1);
    }
    const wanted = sequences
      ? Object.entries(sequences).filter(([key, seq]) => (seq > (state.watermarks?.[key] ?? 0) || key in readFrom) && inList(key)).map(([key]) => key)
      : [...new Set(Object.values(state.pending).map(prompt => prompt.sessionKey))].filter(inList);
    const queue = [...wanted];
    const incomplete = new Set<string>();
    const worker = async () => {
      for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
        const after = Math.min(repliesRef.current.watermarks?.[key] ?? 0, readFrom[key] ?? Infinity);
        const { messages, complete } = await fetchMessagesAfter(gateway, key, after);
        const seq = sequences?.[key];
        if (!complete) incomplete.add(key);
        updateReplies(next => {
          const result = messages.reduce((acc, message) => applyMessage(acc, message, shownRef.current), next);
          return complete && seq !== undefined ? advanceWatermark(result, key, seq) : result;
        });
      }
    };
    await Promise.all([worker(), worker()]);
    // A turn can end without writing anything; the conversation's turns say whether a waiting prompt's turn is over.
    const waiting = [...new Set(Object.values(repliesRef.current.pending).map(prompt => prompt.sessionKey))]
      .filter(key => inList(key) && knownPromptTurns(repliesRef.current, key).length > 0);
    await Promise.all(waiting.map(async key => {
      try {
        const { ended, newest } = await fetchEndedTurns(gateway, key);
        updateReplies(next => knownPromptTurns(next, key)
          .filter(turnSeq => ended.has(turnSeq) || (newest !== undefined && turnSeq < newest))
          .reduce((acc, turnSeq) => endTurn(acc, key, turnSeq), next));
      } catch { /* The prompt keeps waiting until its turn is seen to end. */ }
    }));
    if (sequences && connection.current === generation) {
      behind.current = incomplete;
      caughtUp.current = generation;
    }
  }, [configured.gateway, configured.principalKey, updateReplies]);

  useEffect(() => {
    let rosterTimer: ReturnType<typeof setTimeout> | undefined;
    const lifetime = new AbortController();
    let pillTimer: ReturnType<typeof setTimeout> | undefined;
    let pillRead = false;
    let pillPending = false;
    let retry = 1000;
    async function refreshPills() {
      pillPending = true;
      if (pillRead || lifetime.signal.aborted) return;
      pillRead = true;
      clearTimeout(pillTimer);
      try {
        while (pillPending && !lifetime.signal.aborted) {
          pillPending = false;
          const snapshot = await fetchDecisionPills(configured.gateway, lifetime.signal);
          if (!lifetime.signal.aborted) setDecisionPills(snapshot);
          retry = 1000;
        }
      } catch {
        if (!lifetime.signal.aborted) {
          pillTimer = setTimeout(() => void refreshPills(), retry);
          retry = Math.min(30_000, retry * 2);
        }
      } finally { pillRead = false; }
    }
    const stop = followChanges(configured.gateway, (event: FeedEvent) => {
      switch (event.kind) {
        case 'decision-pills':
          void refreshPills();
          break;
        case 'ready':
          void refreshPills();
          if (event.reconnect) refreshRoster();
          void catchUp(++connection.current).catch(() => undefined);
          break;
        case 'down':
          connection.current++;
          break;
        case 'message': {
          const live = caughtUp.current === connection.current && !behind.current.has(event.message.sessionKey);
          updateReplies(state => {
            const next = applyMessage(state, event.message, shownRef.current);
            return live ? advanceWatermark(next, event.message.sessionKey, event.message.seq) : next;
          });
          break;
        }
        case 'turn-ended':
          updateReplies(state => endTurn(state, event.sessionKey, event.turnSeq));
          break;
        case 'marker':
          updateReplies(state => applyMarker(state, event.marker, configured.principalKey));
          break;
        case 'session':
          if (event.spawned || event.change === 'retired') void refreshPills();
          setAgents(list => applySessionChange(list, event.change, event.payload, event.sessionKey));
          if (event.change === 'retired') closeIfShowing(event.sessionKey);
          // A new agent's parent is settled by the full list.
          if (event.spawned) { if (rosterTimer) clearTimeout(rosterTimer); rosterTimer = setTimeout(refreshRoster, 500); }
          break;
        default:
      }
    });
    return () => { lifetime.abort(); clearTimeout(pillTimer); stop(); if (rosterTimer) clearTimeout(rosterTimer); };
  }, [configured.gateway, configured.principalKey, catchUp, closeIfShowing, refreshRoster, updateReplies]);

  // Seeing a conversation marks its newest reply read on this browser.
  useEffect(() => { if (shown) updateReplies(state => markSeen(state, shown)); }, [shown, replies.latestReply[shown ?? ''], updateReplies]);
  useEffect(() => {
    const visible = () => setReplies(state => ({ ...state }));
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, []);

  const select = useCallback((key: string, history: 'push' | 'none' = 'push') => {
    setSelected(key);
    setInactive(undefined);
    setLinkGateway(undefined);
    setRecent(list => [key, ...list.filter(item => item !== key)]);
    setDrawerOpen(false);
    setSpotlightOpen(false);
    if (history === 'push' && selectedFromLocation() !== key) {
      const url = new URL(window.location.href);
      url.search = new URLSearchParams({ session: key }).toString();
      window.history.pushState(null, '', url);
    }
  }, []);
  useEffect(() => {
    const pop = () => {
      const key = selectedFromLocation();
      setSelected(key);
      setInactive(undefined);
      setLinkGateway(otherGateway(new URLSearchParams(window.location.search), configured.gateway));       if (key) setRecent(list => [key, ...list.filter(item => item !== key)]);
    };
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, [configured.gateway]);
  useEffect(() => { if (selected) setRecent(list => list[0] === selected ? list : [selected, ...list.filter(item => item !== selected)]); }, []);

  // A Tuner link of this Chat in a message switches the conversation here, as the sidebar does; an
  // agent the list does not know yet is checked against a fresh list, which closes it if it is gone.
  const onWebLinkClick = useCallback((url: URL) => {
    const key = tunerLinkSession(url);
    if (key === undefined) return false;
    select(key);
    // A link naming another Gateway says so, as it does when the page opens with it.
    setLinkGateway(otherGateway(url.searchParams, configured.gateway));
    if (!agentsRef.current.some(agent => agent.sessionKey === key)) refreshRoster();
    return true;
  }, [select, refreshRoster, configured.gateway]);

  const toggleSidebar = useCallback(() => {
    if (window.matchMedia(NARROW_QUERY).matches) setDrawerOpen(open => !open);
    else setUi(state => ({ ...state, sidebarOpen: !state.sidebarOpen }));
  }, []);
  const sidebarVisible = narrow ? drawerOpen : ui.sidebarOpen;

  // Shortcuts: Spotlight, the sidebar and its filter.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const inChat = event.target instanceof Element && Boolean(event.target.closest('.tuner-chat'));
      const key = event.key.toLowerCase();
      const spotlight = (event.metaKey && !event.ctrlKey && key === 'k') ||
        (event.ctrlKey && !event.metaKey && (event.code === 'Space' || (key === 'k' && !inChat)));
      if (spotlight && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        setSpotlightOpen(open => !open);
      } else if (event.ctrlKey && !event.metaKey && !event.altKey && key === '\\') {
        event.preventDefault();
        toggleSidebar();
      } else if (event.ctrlKey && !event.metaKey && !event.altKey && key === '/') {
        event.preventDefault();
        if (window.matchMedia(NARROW_QUERY).matches) setDrawerOpen(true);
        else setUi(state => ({ ...state, sidebarOpen: true }));
        setTimeout(() => filterInput.current?.focus(), 0);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [toggleSidebar]);

  const observer = useMemo<ChatObserver>(() => ({
    onSendStarted: (key, cid) => updateReplies(state => notePrompt(state, key, cid)),
    onSendAccepted: (key, cid) => updateReplies(state => acceptPrompt(state, key, cid)),
    onSendFailed: (_key, cid) => updateReplies(state => failPrompt(state, cid)),
  }), [updateReplies]);

  const dismissReply = useCallback((key: string) => {
    const reply = repliesRef.current.latestReply[key];
    updateReplies(state => dismiss(state, key));
    if (reply !== undefined && configured.readMarkerRoute) {
      void advanceSharedMarker(configured.gateway, configured.principalKey, key, reply).catch(() => {});
    }
  }, [configured.gateway, configured.principalKey, configured.readMarkerRoute, updateReplies]);

  // Filters apply to every section; counts follow them.
  const archetypes = useMemo(() => [...new Set(agents.map(agent => agent.archetype ?? 'unknown'))].sort(), [agents]);
  const chosenArchetypes = useMemo(() => new Set(ui.archetypes.filter(item => archetypes.includes(item))), [ui.archetypes, archetypes]);
  const filtering = query.trim() !== '' || chosenArchetypes.size > 0;
  const matches = useCallback((agent: TunerAgent) => nameMatches(agent, query) &&
    (chosenArchetypes.size === 0 || chosenArchetypes.has(agent.archetype ?? 'unknown')), [query, chosenArchetypes]);
  const byKey = useMemo(() => new Map(agents.map(agent => [agent.sessionKey, agent])), [agents]);
  const collapsed = useMemo(() => new Set(ui.collapsed), [ui.collapsed]);
  const tree = useMemo(() => agentTree(agents, matches, filtering, collapsed), [agents, matches, filtering, collapsed]);
  const agentCount = filtering ? agents.filter(matches).length : agents.length;
  const repliesRows = useMemo(() => repliesOrder(replies, agents.map(agent => agent.sessionKey), decisionPills)
    .filter(key => decisionPills.has(key) || key !== shown || isWaiting(replies, key)).map(key => byKey.get(key)!).filter(matches), [replies, agents, byKey, shown, matches, decisionPills]);
  const recentRows = useMemo(() => {
    const listed = recent.filter(key => byKey.has(key));
    const visible = listed.slice(0, RECENT_LIMIT);
    const extra = listed.slice(RECENT_LIMIT).filter(key => isWaiting(replies, key));
    return [...visible, ...extra].map(key => byKey.get(key)!).filter(matches);
  }, [recent, byKey, replies, matches]);

  const selectedAgent = selected ? byKey.get(selected) : undefined;
  const target = useMemo<ChatTarget | undefined>(() => selected ? { ...configured, sessionKey: selected } : undefined,
    [configured, selected]);
  const connectionDetails = useMemo<ConnectionDetailRow[] | undefined>(() => selectedAgent ? [
    { label: 'Harness', value: <span className="tuner-detail-harness"><MakerLogo harness={selectedAgent.harness} />
      {selectedAgent.harness ?? 'Unavailable'}{harnessMaker(selectedAgent.harness) ? ` (${harnessMaker(selectedAgent.harness)!.name})` : ''}</span> },
    { label: 'Model', value: selectedAgent.model ?? 'Unavailable' },
    { label: 'Effort', value: selectedAgent.effort ?? 'Unavailable' },
  ] : undefined, [selectedAgent]);

  const setSection = (name: SectionName) => setUi(state => ({ ...state, sections: { ...state.sections, [name]: !state.sections[name] } }));
  const toggleBranch = (key: string) => setUi(state => ({ ...state,
    collapsed: state.collapsed.includes(key) ? state.collapsed.filter(item => item !== key) : [...state.collapsed, key] }));
  const toggleArchetype = (name: string) => setUi(state => ({ ...state,
    archetypes: state.archetypes.includes(name) ? state.archetypes.filter(item => item !== name) : [...state.archetypes, name] }));

  const row = (agent: TunerAgent, extra?: { readonly depth?: number; readonly context?: boolean; readonly branch?: ReactNode;
    readonly remove?: { readonly label: string; readonly run: () => void }; readonly unread?: boolean; readonly decisionPill?: DecisionPill }) =>
    <AgentRow key={agent.sessionKey} agent={agent} selected={agent.sessionKey === selected} waiting={isWaiting(replies, agent.sessionKey)}
      onSelect={() => select(agent.sessionKey)} {...extra} />;

  return <div className={`tuner ${narrow ? 'tuner-narrow' : 'tuner-wide'} ${sidebarVisible ? 'tuner-sidebar-open' : 'tuner-sidebar-closed'}`}>
    <aside className="tuner-sidebar" aria-label="Agents" aria-hidden={!sidebarVisible} inert={!sidebarVisible}>
      <div className="tuner-sidebar-tools">
        <label className="tuner-filter">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>
          <input ref={filterInput} type="search" placeholder="Filter agents" aria-label="Filter agents by name" value={query}
            onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') setQuery(''); }} />
        </label>
        <div className="tuner-archetype">
          <button type="button" className={`tuner-icon-button ${chosenArchetypes.size ? 'tuner-active' : ''}`}
            aria-label={chosenArchetypes.size ? `Archetype filter: ${[...chosenArchetypes].join(', ')}` : 'Filter by archetype'}
            aria-expanded={archetypeMenuOpen} onClick={() => setArchetypeMenuOpen(open => !open)}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4" /></svg>
          </button>
          {archetypeMenuOpen && <>
            <div className="tuner-menu-scrim" onClick={() => setArchetypeMenuOpen(false)} />
            <div className="tuner-menu" role="group" aria-label="Archetypes"
              onKeyDown={event => { if (event.key === 'Escape') setArchetypeMenuOpen(false); }}>
              <button type="button" className="tuner-menu-item" onClick={() => setUi(state => ({ ...state, archetypes: [] }))}
                aria-pressed={chosenArchetypes.size === 0}>All archetypes</button>
              {archetypes.map(name => <button key={name} type="button" className="tuner-menu-item" aria-pressed={chosenArchetypes.has(name)}
                onClick={() => toggleArchetype(name)}>{name}</button>)}
            </div>
          </>}
        </div>
      </div>
      <div className="tuner-sections">
        <Section name="Replies" count={repliesRows.length} open={ui.sections.replies} onToggle={() => setSection('replies')}>
          {repliesRows.map(agent => row(agent, { unread: hasUnread(replies, agent.sessionKey), decisionPill: decisionPills.get(agent.sessionKey),
            remove: decisionPills.has(agent.sessionKey) ? undefined
              : { label: `Dismiss ${agent.displayName} from Replies`, run: () => dismissReply(agent.sessionKey) } }))}
        </Section>
        <Section name="Recent" count={recentRows.length} open={ui.sections.recent} onToggle={() => setSection('recent')}>
          {recentRows.map(agent => row(agent, {
            remove: { label: `Remove ${agent.displayName} from Recent`, run: () => setRecent(list => list.filter(key => key !== agent.sessionKey)) } }))}
        </Section>
        <Section name="Agents" count={agentCount} open={ui.sections.agents} onToggle={() => setSection('agents')}
          note={incompleteCount > 0 ? incompleteMessage(incompleteCount) : undefined}
          status={loading ? <span className="tuner-spinner tuner-title-spinner" role="status" aria-label="Loading agents" />
            : rosterError ? <button type="button" className="tuner-warning" aria-label="Agents could not be loaded. Show the error"
              onClick={() => setErrorOpen(true)}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5 22 20.5H2Z" /><path d="M12 10v4.5M12 17.4v.1" /></svg>
            </button> : undefined}>
          {tree.map(item => row(item.agent, { depth: item.depth, context: item.context,
            branch: item.hasChildren ? <button type="button" className={`tuner-branch ${item.expanded ? 'tuner-expanded' : ''}`}
              aria-label={`${item.expanded ? 'Collapse' : 'Expand'} ${item.agent.displayName}`} aria-expanded={item.expanded}
              disabled={filtering} onClick={event => { event.stopPropagation(); toggleBranch(item.agent.sessionKey); }}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg></button> : undefined }))}
        </Section>
      </div>
    </aside>
    {narrow && <div className="tuner-scrim" aria-hidden="true" onClick={() => setDrawerOpen(false)} />}
    <main className="tuner-chat" aria-label="Conversation">
      <div className="tuner-chrome">
        <button type="button" className="tuner-glass-button" onClick={toggleSidebar}
          aria-label={sidebarVisible ? 'Hide agents' : 'Show agents'} aria-expanded={sidebarVisible}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="3" /><path d="M9.5 4.5v15" /></svg>
        </button>
        <button type="button" className="tuner-glass-button" onClick={() => setSpotlightOpen(true)} aria-label="Find an agent">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>
        </button>
      </div>
      {/* One live region stays mounted, so a notice that appears later is announced. */}
      <div className="tuner-notices" role="status" aria-live="polite">
        {linkGateway !== undefined && <Notice onDismiss={() => setLinkGateway(undefined)}>
          This link is for another Gateway, {linkGateway}. Tuner shows the agents of this Chat’s Gateway, {configured.gateway}.
        </Notice>}
        {inactive !== undefined && <Notice onDismiss={() => setInactive(undefined)}>{inactive} is no longer active.</Notice>}
      </div>
      {target ? <ChatPane target={target} observer={observer} connectionDetails={connectionDetails} onWebLinkClick={onWebLinkClick} />
        : <div className="tuner-empty"><p>Choose an agent to open its conversation.</p></div>}
    </main>
    {spotlightOpen && <Spotlight agents={agents} loading={!listKnown} incompleteCount={incompleteCount} onClose={() => setSpotlightOpen(false)} onSelect={key => select(key)} />}
    {errorOpen && rosterError && <ErrorDialog text={rosterError} onClose={() => setErrorOpen(false)} onRetry={() => { setErrorOpen(false); refreshRoster(); }} />}
  </div>;
}

/** The desktop app's words for agents the list could not read. */
const incompleteMessage = (count: number) => `Incomplete roster: ${count} unreadable ${count === 1 ? 'entry' : 'entries'}.`;

function Notice({ children, onDismiss }: { readonly children: ReactNode; readonly onDismiss: () => void }) {
  return <div className="tuner-notice">
    <p>{children}</p>
    <button type="button" className="tuner-notice-dismiss" aria-label="Dismiss" onClick={onDismiss}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17" /></svg>
    </button>
  </div>;
}

function Section({ name, count, open, onToggle, status, note, children }: {
  readonly name: string; readonly count: number; readonly open: boolean; readonly onToggle: () => void;
  readonly status?: ReactNode; readonly note?: string; readonly children: ReactNode;
}) {
  const id = `tuner-section-${name.toLowerCase()}`;
  return <section className={`tuner-section ${open ? 'tuner-section-open' : ''}`} aria-labelledby={`${id}-title`}>
    <div className="tuner-section-header">
      <button type="button" id={`${id}-title`} className="tuner-section-title" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        <svg className="tuner-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
        <span>{name}</span>
        <span className="tuner-count" aria-label={`${count} ${count === 1 ? 'agent' : 'agents'}`}>{count}</span>
      </button>
      {status}
    </div>
    <div className="tuner-section-body" id={id} aria-hidden={!open} inert={!open}>
      <div className="tuner-section-rows">
        {note && <p className="tuner-incomplete">{note}</p>}
        <div role="list">{children}</div>
      </div>
    </div>
  </section>;
}

function AgentRow({ agent, selected, waiting, unread, decisionPill, depth = 0, context, branch, remove, onSelect }: {
  readonly agent: TunerAgent; readonly selected: boolean; readonly waiting: boolean; readonly unread?: boolean; readonly decisionPill?: DecisionPill;
  readonly depth?: number; readonly context?: boolean; readonly branch?: ReactNode;
  readonly remove?: { readonly label: string; readonly run: () => void }; readonly onSelect: () => void;
}) {
  const caption = agentCaption(agent);
  return <div role="listitem" className={`tuner-row ${selected ? 'tuner-selected' : ''} ${context ? 'tuner-context' : ''}`}
    style={{ '--tuner-depth': depth } as React.CSSProperties} data-session-key={agent.sessionKey}>
    <span className="tuner-branch-slot">{branch}</span>
    <button type="button" className="tuner-row-main" onClick={onSelect} aria-current={selected ? 'page' : undefined}>
      <span className="tuner-row-name">{agent.displayName}</span>
      {(caption || harnessMaker(agent.harness)) && <span className="tuner-row-caption">
        <MakerLogo harness={agent.harness} /><span>{caption}</span>
      </span>}
    </button>
    <span className="tuner-row-status">
      {waiting && <span className="tuner-spinner" role="status" aria-label="Waiting for a reply" />}
      {decisionPill ? <span className="tuner-unread tuner-decision-dot" role="status" aria-label="Open decision request"
        style={{ '--tuner-decision-light': decisionPill.color.light, '--tuner-decision-dark': decisionPill.color.dark } as React.CSSProperties} />
        : !waiting && unread ? <span className="tuner-unread" role="status" aria-label="Unread reply" /> : null}
    </span>
    {remove && <button type="button" className="tuner-row-remove" aria-label={remove.label} onClick={remove.run}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17" /></svg>
    </button>}
  </div>;
}

function Spotlight({ agents, loading, incompleteCount, onClose, onSelect }: {
  readonly agents: readonly TunerAgent[]; readonly loading: boolean; readonly incompleteCount: number; readonly onClose: () => void; readonly onSelect: (key: string) => void;
}) {
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const results = useMemo(() => agents.filter(agent => nameMatches(agent, text)), [agents, text]);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => setActive(0), [text]);
  useEffect(() => {
    document.querySelector('.tuner-spotlight-result[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  const onKey = (event: ReactKeyboardEvent) => {
    if (event.key === 'Escape') { event.preventDefault(); onClose(); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); setActive(index => Math.min(index + 1, results.length - 1)); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setActive(index => Math.max(index - 1, 0)); }
    else if (event.key === 'Enter' && results[active]) { event.preventDefault(); onSelect(results[active].sessionKey); }
  };
  return <div className="tuner-overlay" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="tuner-spotlight" role="dialog" aria-modal="true" aria-label="Find an agent" onKeyDown={onKey}>
      <input ref={input} className="tuner-spotlight-input" type="text" role="combobox" aria-expanded="true"
        aria-controls="tuner-spotlight-results" aria-activedescendant={results[active] ? `tuner-spotlight-${active}` : undefined}
        placeholder="Find an agent" aria-label="Find an agent" value={text} onChange={event => setText(event.target.value)} />
      <div className="tuner-spotlight-results" id="tuner-spotlight-results" role="listbox" aria-label="Agents">
        {results.map((agent, index) => <div key={agent.sessionKey} id={`tuner-spotlight-${index}`} role="option"
          className="tuner-spotlight-result" aria-selected={index === active}
          onMouseMove={() => setActive(index)} onClick={() => onSelect(agent.sessionKey)}>
          <span className="tuner-row-name">{agent.displayName}</span>
          <span className="tuner-row-caption"><MakerLogo harness={agent.harness} /><span>{agentCaption(agent)}</span></span>
        </div>)}
        {loading ? <p className="tuner-spotlight-none" role="status"><span className="tuner-spinner" aria-hidden="true" />Loading agents…</p>
          : !results.length && <p className="tuner-spotlight-none">No agent matches.</p>}
      </div>
      {incompleteCount > 0 && <p className="tuner-incomplete">{incompleteMessage(incompleteCount)}</p>}
    </div>
  </div>;
}

function ErrorDialog({ text, onClose, onRetry }: { readonly text: string; readonly onClose: () => void; readonly onRetry: () => void }) {
  const [copied, setCopied] = useState(false);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => { close.current?.focus(); }, []);
  return <div className="tuner-overlay" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}
    onKeyDown={event => { if (event.key === 'Escape') onClose(); }}>
    <div className="tuner-dialog" role="alertdialog" aria-modal="true" aria-labelledby="tuner-error-title">
      <h2 id="tuner-error-title">Agents could not be loaded</h2>
      <pre className="tuner-error-text">{text}</pre>
      <div className="tuner-dialog-actions">
        <button type="button" onClick={() => {
          void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => setCopied(false));
        }}>{copied ? 'Copied' : 'Copy'}</button>
        <button type="button" onClick={onRetry}>Try again</button>
        <button ref={close} type="button" className="tuner-primary" onClick={onClose}>Close</button>
      </div>
    </div>
  </div>;
}
