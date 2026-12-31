import { useEffect, useMemo, useState } from 'react';
import { WorkItemSheet } from '../src/WorkItemStrip';
import { AgentNames } from '../src/workItemChain';
import { isWorkItemId } from '../src/workItemId';
import { WorkItemPills } from '../src/workItemPills';
import { createWorkItemPillsTransport } from '../src/workItemPillsTransport';
import { browserHost } from './browserHost';
import { loadConfiguredChatTarget, type ChatTarget } from './entry';
import '../src/style.css';

type PageState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly target: ChatTarget }
  | { readonly status: 'error'; readonly message: string };

const pageShown = () => document.visibilityState === 'visible';
/** An agent's own chat from this page: this Chat's Tuner page at that agent. */
const agentChat = (sessionKey: string) => ({ href: `/tuner?session=${encodeURIComponent(sessionKey)}` });

/** The work item viewer on a page of its own, at /work-items/<id>, optionally ?step=<step id>. */
export function WorkItemViewerPage() {
  const query = new URLSearchParams(window.location.search);
  const pathId = /^\/work-items\/([^/]+)$/.exec(window.location.pathname)?.[1];
  let id = query.get('wi')?.trim() ?? '';
  if (pathId) {
    try { id = decodeURIComponent(pathId); } catch { id = pathId; }
  }
  const step = query.get('step')?.trim() || undefined;
  const [page, setPage] = useState<PageState>({ status: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    void loadConfiguredChatTarget(fetch, controller.signal).then(
      (target) => setPage({ status: 'ready', target }),
      (error: unknown) => {
        if (!controller.signal.aborted) setPage({ status: 'error', message: error instanceof Error ? error.message : 'The Chat service is unavailable.' });
      });
    return () => controller.abort();
  }, []);

  if (!id || !isWorkItemId(id)) return <main className="chat-entry-state">
    <p>{id ? 'This address does not name a work item.' : 'This page shows one work item.'}</p>
    <p>Open a work item from Chat, or use <code>/work-items/&lt;id&gt;</code> with its full ID.</p>
  </main>;
  if (page.status === 'loading') return <main className="chat-entry-state" aria-busy="true"><p role="status">Connecting…</p></main>;
  if (page.status === 'error') return <main className="chat-entry-state" role="alert"><p>Couldn’t open the work item.</p>
    <details><summary>Details</summary><p>{page.message}</p></details></main>;
  if (page.target.workItemPillsEnabled !== true) return <main className="chat-entry-state">
    <p>Work items are not shown by this Chat service.</p>
  </main>;
  return <Viewer key={id} id={id} step={step} target={page.target} />;
}

function Viewer({ id, step, target }: { readonly id: string; readonly step?: string; readonly target: ChatTarget }) {
  const { pills, transport, connected, dispose } = useMemo(() => {
    const host = browserHost(target);
    const transport = createWorkItemPillsTransport({ baseUrl: `${window.location.origin}/__chat`,
      fetch: (input, init) => host.fetch(input, init),
      openAuthenticatedWorkChanges: (signal) => host.openAuthenticatedWorkChanges!(signal) });
    const lifetime = new AbortController();
    // The page keeps this one item current the way Chat keeps a pill current: its changes are
    // followed, and it is read again when it changes while the page is shown.
    // A read that finds the item gone for this reader clears it everywhere it is shown.
    const read = () => transport.readItem(id, lifetime.signal).then(summary => {
      if (summary) pills.setItems(new Map([[id, summary]]));
      else pills.noteUnavailable(id);
    }, () => {});
    const pills: WorkItemPills = new WorkItemPills({ transport, refreshItems: () => { void read(); } });
    // The viewer opens once its change socket is up (or could not be), so it follows the item live from the start.
    const connected = pills.watch([id]).catch(() => {}).then(read);
    return { pills, transport, connected, dispose: () => { lifetime.abort(); pills.dispose(); } };
  }, [id, target]);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let current = true;
    void connected.then(() => { if (current) setReady(true); });
    return () => { current = false; };
  }, [connected]);
  const names = useMemo(() => new AgentNames(), [pills]);
  useEffect(() => {
    const visible = () => pills.setVisible(new Set([id]), pageShown());
    visible();
    document.addEventListener('visibilitychange', visible);
    return () => { document.removeEventListener('visibilitychange', visible); dispose(); };
  }, [id, pills, dispose]);
  return <section className="tb-chat tb-chat-work-viewer-page" aria-label="Work item">
    {ready ? <WorkItemSheet id={id} pills={pills} transport={transport} names={names} focusStep={step} standalone agentChat={agentChat} />
      : <p className="chat-entry-state" role="status">Connecting…</p>}
  </section>;
}
