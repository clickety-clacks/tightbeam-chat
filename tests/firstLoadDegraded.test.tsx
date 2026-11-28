import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalFixtureTransport, fixtureTarget } from '../examples/mockTransport';
import { createTightbeamAdapter, TightbeamChat } from '../src';
import type { SessionRecordEvent, WorkItemSummary } from '../src/types';
import type { WorkItemPillsTransport } from '../src/workItemPillsTransport';

/**
 * First load against a degraded Gateway, in simulated time: each Gateway read can be slow,
 * fail its first attempts, and the live feed can drop repeatedly (a crash loop). Measures
 * when the transcript and the work-item pills first appear. The transcript must not wait
 * for more than its own reads, and pills must arrive once the Gateway answers.
 */

type Fault = { readonly latency: number; readonly failFirst?: number };
type Scenario = {
  readonly session: Fault; readonly tail: Fault; readonly recordEvents: Fault; readonly list: Fault;
  /** Drop the live feed this often, this many times, as a restarting Gateway does. */
  readonly feedDrops?: { readonly everyMs: number; readonly count: number };
};

class Visible {
  observe() {} unobserve() {} disconnect() {}
  constructor(readonly report: unknown) {}
}

const item: WorkItemSummary = { id: 'wi_00000000-0000-4000-8000-000000000001', title: 'Product: Degraded load',
  state: 'open', started: true, holders: ['agent:a'], failReason: null, createdAt: Date.now() - 1000, rowVersion: 1 };

const pills: WorkItemPillsTransport = {
  openChanges: async () => ({ watch: async () => {}, unwatch() {}, close() {} }),
  readItem: async () => item,
  readTurn: async (seq) => ({ seq, workItemId: item.id, status: 'running' }),
  readCards: async () => ({ item, cards: [] }),
  readBreathing: async () => ({ reason: 'idle', holders: [] }),
  readWait: async () => undefined,
  readMyQuestions: async () => [],
  readAgentQuestions: async () => [],
  readAgentName: async () => 'Agent',
};

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
  });
}

async function measure(name: string, scenario: Scenario, limitMs = 90_000) {
  const fixture = new LocalFixtureTransport();
  const calls: Record<string, number> = {};
  const faulty = <T,>(label: string, fault: Fault, run: () => Promise<T>) => async (signal?: AbortSignal): Promise<T> => {
    const attempt = calls[label] = (calls[label] ?? 0) + 1;
    await wait(fault.latency, signal);
    if (attempt <= (fault.failFirst ?? 0)) throw new Error('HTTP 502');
    return run();
  };
  const filed: SessionRecordEvent = { eventId: `work_item.filed:${item.id}`, sessionKey: 'fixture-session',
    kind: 'work_item.filed', at: item.createdAt, record: { type: 'work-item', id: item.id, workItemId: item.id, detail: '' },
    actorSessionKey: 'fixture-session', tiedAs: ['creator'], cause: null, noticeMessageIds: [] };
  const { readSession, readTail } = fixture;
  const session = faulty('session', scenario.session, () => readSession('fixture-session'));
  const tail = faulty('tail', scenario.tail, () => readTail());
  const events = faulty('recordEvents', scenario.recordEvents, async () => ({ items: [filed], oldestCursor: null, hasOlder: false }));
  const list = faulty('list', scenario.list, async () => ({ items: [item], oldestCursor: null, hasOlder: false }));
  const transport = Object.assign(fixture, {
    targetGateway: 'https://gateway.example',
    readSession: (_key: string, signal?: AbortSignal) => session(signal),
    readTail: (_key: string, signal?: AbortSignal) => tail(signal),
    readRecordEvents: (_key: string, _before: string | undefined, signal?: AbortSignal) => events(signal),
    readFiledWorkItems: (_key: string, _options: unknown, signal?: AbortSignal) => list(signal),
    workItemPills: pills,
  });
  const adapter = createTightbeamAdapter(transport, { ...fixtureTarget, label: 'fixture' });
  const view = render(<TightbeamChat sessionKey="fixture-session" adapter={adapter} />);
  let transcriptAt: number | undefined;
  let pillsAt: number | undefined;
  let drops = 0;
  for (let at = 0; at <= limitMs; at += 50) {
    if (transcriptAt === undefined && view.container.querySelector('[data-scroll-key]')) transcriptAt = at;
    if (pillsAt === undefined && view.container.querySelector('[data-work-item]')) pillsAt = at;
    if (transcriptAt !== undefined && pillsAt !== undefined) break;
    if (scenario.feedDrops && drops < scenario.feedDrops.count && at > 0 && at % scenario.feedDrops.everyMs === 0) {
      drops++;
      act(() => fixture.disconnect());
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  }
  const result = { scenario: name, transcriptMs: transcriptAt ?? null, pillsMs: pillsAt ?? null, calls };
  // Read by the before/after comparison; the assertions below are this branch's contract.
  console.log(`[first-load] ${JSON.stringify(result)}`);
  view.unmount();
  return result;
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.now() });
  vi.stubGlobal('IntersectionObserver', Visible);
  window.localStorage.clear();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

// Each scenario steps up to 90 simulated seconds in 50 ms increments.
describe('first load against a degraded Gateway', { timeout: 60_000 }, () => {
  it('shows the transcript after the slower of the session and history reads, not their sum', async () => {
    const result = await measure('slow', {
      session: { latency: 3_000 }, tail: { latency: 3_000 }, recordEvents: { latency: 2_000 }, list: { latency: 1_000 },
    });
    expect(result.transcriptMs).not.toBeNull();
    expect(result.transcriptMs!).toBeLessThan(4_000);
    expect(result.pillsMs).not.toBeNull();
  });

  it('loads the pills while the live feed keeps dropping, as in a Gateway crash loop', async () => {
    const result = await measure('crash-loop', {
      session: { latency: 800, failFirst: 2 }, tail: { latency: 800, failFirst: 2 },
      recordEvents: { latency: 3_000 }, list: { latency: 500 },
      feedDrops: { everyMs: 2_000, count: 10 },
    });
    expect(result.transcriptMs).not.toBeNull();
    expect(result.pillsMs).not.toBeNull();
  });

  it('retries a failed work-item list on its own once the feed has settled', async () => {
    const result = await measure('list-fails-once', {
      session: { latency: 200 }, tail: { latency: 200 }, recordEvents: { latency: 200 }, list: { latency: 200, failFirst: 1 },
    });
    expect(result.transcriptMs).not.toBeNull();
    expect(result.pillsMs).not.toBeNull();
    expect(result.pillsMs!).toBeLessThan(35_000);
  });
});
