import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TightbeamChat, type TightbeamChatProps } from '../src/TightbeamChat';
import { useReadingPosition } from '../src/useReadingPosition';
import { resetExpandedPromptsForTests } from '../src/PromptClamp';
import { createTightbeamAdapter } from '../src/runtime';
import { createTurnProvenance } from '../src/provenance';
import { type ChangeCallbacks, type ChatTransport, type ConversationPage, type TargetProfile } from '../src/types';
import type { CanonicalMessage, ChatRuntime, ConversationRecord, RuntimeState } from '../src/types';

class ReadingRuntime implements ChatRuntime {
  listeners = new Set<() => void>();
  state: RuntimeState = { sessionKey: 'reading', principalKey: 'person', generation: 1, status: 'ready', targetLabel: 'Example', records: [],
    provenanceAvailable: false, hasOlder: false, loadingOlder: false, sends: [], agentDisplayName: 'Assistant' };
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  publish(patch: Partial<RuntimeState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(listener => listener());
  }
  loadOlder = async () => {};
  rebuild = async () => {};
  send: ChatRuntime['send'] = () => null;
  retrySend = async () => {};
  observeHostSend = () => () => {};
  refreshHostSend = async () => 'absent' as const;
  retryHostSend = () => {};
  recordHostSendOutcome = () => {};
  markHostSendUncertain = () => {};
  dispose = () => {};
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const message = (id: number): CanonicalMessage => ({ kind: 'message', id: `message-${id}`, sessionKey: 'reading',
  seq: id, rowVersion: 1, role: 'user', sender: 'user:person', content: `Message ${id}`, raw: {} });
const receivedMessage = (id: number): CanonicalMessage => ({ ...message(id), sender: 'user:someone-else' });
const initialRows = Array.from({ length: 20 }, (_, i) => message(i));
const latestButtonName = /^(?:\d+ unseen messages?|Scroll to bottom)$/;
function createReconnectFixture(options: {
  failOpenAttempts?: readonly number[];
  resolveCatchUpImmediately?: boolean;
} = {}) {
  const profile: TargetProfile = { identity: 'fixture:arrival-recovery', label: 'Recovery', capabilities: {
    newestTail: true, stableOlderCursor: true, retainedHistoryAcrossResets: true,
    orderedTransitions: true, snapshotCoverage: true, versionedNotices: true,
    humanSendDedupe: true, authoritativeTurnProvenance: true,
  } };
  const catchUpStarted = deferred<void>();
  const catchUpResponse = deferred<ConversationPage>();
  const recoveryRows = Array.from({ length: 20 }, (_, index) => message(index + 1));
  let callbacks: ChangeCallbacks | undefined;
  let connectionCount = 0;
  let closedConnectionCount = 0;
  const transport: ChatTransport = {
    currentIdentity: () => ({ principalKey: 'person', deviceId: 'browser' }),
    inspectTarget: async () => profile,
    openChanges: async (_key, nextCallbacks) => {
      connectionCount++;
      if (options.failOpenAttempts?.includes(connectionCount)) {
        throw new Error(`Connection unavailable on attempt ${connectionCount}`);
      }
      callbacks = nextCallbacks;
      let closed = false;
      return { close: () => {
        if (closed) return;
        closed = true;
        closedConnectionCount++;
        if (callbacks === nextCallbacks) callbacks = undefined;
      } };
    },
    readSession: async (sessionKey) => ({ sessionKey, rowVersion: 1, displayName: 'Assistant', raw: {} }),
    readTail: async () => ({ records: recoveryRows, oldestCursor: recoveryRows[0].id,
      newestCursor: 'after:20', hasOlder: false, hasNewer: false, coverage: 'reading' }),
    readAfter: async (_key, after) => {
      expect(after).toBe('after:20');
      catchUpStarted.resolve();
      if (options.resolveCatchUpImmediately) {
        return { records: [], oldestCursor: recoveryRows[0].id, newestCursor: 'after:20',
          hasOlder: false, hasNewer: false, coverage: 'reading' };
      }
      return catchUpResponse.promise;
    },
    readOlder: async (sessionKey) => ({ records: [], oldestCursor: null, hasOlder: false, coverage: sessionKey }),
    proveCoverage: () => true,
    sendHuman: async () => ({ outcome: 'accepted' }),
  };
  const runtime = createTightbeamAdapter(transport, profile).open('reading');
  return {
    runtime, catchUpStarted, catchUpResponse, recoveryRows,
    get callbacks() { return callbacks; },
    get connectionCount() { return connectionCount; },
    get closedConnectionCount() { return closedConnectionCount; },
  };
}
let scrollTop = 0;
let clampScrollTopOnRead = false;
let viewportHeight = 300;
let lateLayoutGrowth = 0;
let scrollHeightRowCountOverride: number | undefined;
// Model the stylesheet's tail padding (composer 60px, 16px/rem, no safe-area inset).
let extraBottomSpace = 0;
const rowHeightOverrides = new Map<string, number>();
// How far iOS has moved the page on screen (for example while the keyboard opens).
let rootScreenShift = 0;
const messageBodyTailSpace = 29;
/** Height of a pinned prompt's card (its capped summary) in this hand-laid layout. */
const pinnedCardHeight = 50;
const expectedReplyTopInset = 57;
const expectedVisibleMessageTail = 16;
let latestPromptOverlayHeight = 0;
let scrollTo: ReturnType<typeof vi.fn>;
let reducedMotion = false;
let animate: ReturnType<typeof vi.fn>;
let modelActiveCaptionSlot = false;
const resizeCallbacks = new Set<ResizeObserverCallback>();
const resizeTargets = new Map<ResizeObserverCallback, Set<Element>>();
const animationFrames = new Map<number, { callback: FrameRequestCallback; timer: ReturnType<typeof setTimeout> }>();
let nextAnimationFrameId = 0;
const rows = () => [...document.querySelectorAll<HTMLElement>('article[data-record-key]')];
const styleSource = readFileSync(resolve(process.cwd(), 'src/style.css'), 'utf8');
const hasStableActiveCaptionSlot =
  /\.tb-chat-message-content\s*\{[^}]*--tb-chat-active-caption-height:\s*1\.1rem;[^}]*padding-block-end:\s*calc\(var\(--tb-chat-active-caption-height\)\s*\+\s*[^)]+\);/s.test(styleSource) &&
  /\.tb-chat-active-caption\s*\{[^}]*position:\s*absolute;[^}]*height:\s*var\(--tb-chat-active-caption-height\);/s.test(styleSource);
const keyboardInset = () => Number.parseFloat(document.querySelector<HTMLElement>('.tb-chat')?.style.getPropertyValue('--tb-chat-keyboard-inset') || '0') || 0;
const followsKeyboardInset = styleSource.includes('max-height: calc(100% - var(--tb-chat-keyboard-inset, 0px));');
let keyboardViewportSimulation = false;
const renderedViewportHeight = () => {
  return Math.max(0, viewportHeight - (keyboardViewportSimulation && followsKeyboardInset ? keyboardInset() : 0));
};
const testRowHeight = (row: HTMLElement) => rowHeightOverrides.get(row.dataset.recordKey ?? '') ?? 80;
const scrollHeight = () => {
  const measuredRows = scrollHeightRowCountOverride === undefined || rowHeightOverrides.size > 0 ? rows() : undefined;
  const rowCount = scrollHeightRowCountOverride ?? measuredRows!.length;
  const rowHeightAdjustment = measuredRows?.reduce((total, row) => total + testRowHeight(row) - 80, 0) ?? 0;
  return 32 + rowCount * 92 + rowHeightAdjustment + extraBottomSpace + lateLayoutGrowth + Number.parseFloat(document.querySelector<HTMLElement>('.tb-chat-viewport')?.style.getPropertyValue('--tb-chat-anchor-space') || '0') +
  (modelActiveCaptionSlot && (hasStableActiveCaptionSlot || document.querySelector('.tb-chat-active-caption')) ? 26 : 0);
};
const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 400, width: 400, height, x: 0, y: top, toJSON() {} });
class TestVisualViewport extends EventTarget {
  offsetTop = 0;
  constructor(public height: number) { super(); }
  resizeTo(height: number) {
    this.height = height;
    this.dispatchEvent(new Event('resize'));
  }
}
let restoreVisualViewport: (() => void) | undefined;
function installVisualViewport(height: number) {
  const previous = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  const visualViewport = new TestVisualViewport(height);
  keyboardViewportSimulation = true;
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: visualViewport });
  restoreVisualViewport = () => {
    if (previous) Object.defineProperty(window, 'visualViewport', previous);
    else Reflect.deleteProperty(window, 'visualViewport');
    keyboardViewportSimulation = false;
    restoreVisualViewport = undefined;
  };
  return visualViewport;
}
beforeEach(() => {
  scrollTop = 0;
  clampScrollTopOnRead = false;
  viewportHeight = 300;
  lateLayoutGrowth = 0;
  scrollHeightRowCountOverride = undefined;
  extraBottomSpace = 0;
  rowHeightOverrides.clear();
  latestPromptOverlayHeight = 0;
  reducedMotion = false;
  modelActiveCaptionSlot = false;
  animationFrames.clear();
  nextAnimationFrameId = 0;
  animate = vi.fn(() => ({ cancel: vi.fn(), onfinish: null }));
  Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate });
  vi.stubGlobal('matchMedia', () => ({ matches: reducedMotion }));
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {
      resizeCallbacks.add(callback);
      resizeTargets.set(callback, new Set());
    }
    observe(target: Element) { resizeTargets.get(this.callback)?.add(target); }
    disconnect() { resizeCallbacks.delete(this.callback); resizeTargets.delete(this.callback); }
    unobserve() {}
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const readScrollTop = () => {
      if (clampScrollTopOnRead) scrollTop = Math.max(0, Math.min(scrollTop, scrollHeight() - renderedViewportHeight()));
      return scrollTop;
    };
    if (this.classList.contains('tb-chat')) return rect(-rootScreenShift, keyboardViewportSimulation ? viewportHeight : 50);
    if (this.classList.contains('tb-chat-viewport')) return rect(0, renderedViewportHeight());
    if (this.classList.contains('tb-chat-runtime-notice')) return rect(0, 50);
    if (this.classList.contains('tb-chat-latest-user-prompt') ||
      this.classList.contains('tb-chat-latest-user-prompt-measurement')) {
      if (latestPromptOverlayHeight === 0) return rect(0, 0);
      const top = Number.parseFloat(this.parentElement?.style.getPropertyValue('--tb-chat-floating-prompt-top') || '10') || 0;
      return rect(top, latestPromptOverlayHeight);
    }
    if (this.classList.contains('tb-chat-pinned-rail') || this.classList.contains('tb-chat-pinned-card')) {
      // Stand in for the browser: a rail is its row's box plus the reach the component set,
      // and a card is where a sticky box sits inside that rail.
      const rowBounds = this.closest<HTMLElement>('article[data-record-key]')!.getBoundingClientRect();
      const rail = this.closest<HTMLElement>('.tb-chat-pinned-rail')!;
      const railHeight = rowBounds.height + (Number.parseFloat(rail.style.getPropertyValue('--tb-chat-pinned-rest')) || 0);
      if (this === rail) return rect(rowBounds.top, railHeight);
      const pinLine = Number.parseFloat(document.querySelector<HTMLElement>('.tb-chat-viewport')?.style.getPropertyValue('--tb-chat-pin-line') || '10') || 0;
      return rect(rowBounds.top + Math.max(0, Math.min(pinLine - rowBounds.top, railHeight - pinnedCardHeight)), pinnedCardHeight);
    }
    if (this.classList.contains('tb-chat-scroll-latest')) {
      const composerHidden = this.parentElement?.classList.contains('tb-chat-host-composer-hidden');
      return rect(renderedViewportHeight() - (composerHidden ? 60 : 120), 44);
    }
    if (this.classList.contains('tb-chat-bubble-body')) {
      const row = this.closest<HTMLElement>('article[data-record-key]');
      if (row) {
        const rowBounds = row.getBoundingClientRect();
        const bodyTop = rowBounds.top + 12;
        const bodyBottom = rowBounds.bottom - messageBodyTailSpace;
        return rect(bodyTop, Math.max(0, bodyBottom - bodyTop));
      }
    }
    if (this.classList.contains('tb-chat-composer')) return rect(renderedViewportHeight() - 60, 60);
    const index = this.dataset.testPosition === undefined ? rows().indexOf(this) : Number(this.dataset.testPosition);
    if (index >= 0) {
      const precedingHeight = rowHeightOverrides.size === 0
        ? 0
        : rows().slice(0, index).reduce((total, row) => total + testRowHeight(row) - 80, 0);
      return rect(16 + Number.parseFloat(document.querySelector<HTMLElement>('.tb-chat-viewport')?.style.getPropertyValue('--tb-chat-anchor-space') || '0') + index * 92 + precedingHeight - readScrollTop(), testRowHeight(this));
    }
    return rect(0, 50);
  });
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('tb-chat-viewport') ? scrollHeight() : 40;
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('tb-chat-viewport') ? 400 : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains('tb-chat-viewport')) return renderedViewportHeight();
    return this.classList.contains('tb-chat') && keyboardViewportSimulation ? viewportHeight : 300;
  });
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(() => {
    if (clampScrollTopOnRead) scrollTop = Math.max(0, Math.min(scrollTop, scrollHeight() - renderedViewportHeight()));
    return scrollTop;
  });
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(value => { scrollTop = Math.max(0, Math.min(value, scrollHeight() - renderedViewportHeight())); });
  scrollTo = vi.fn(function (this: HTMLElement, options: ScrollToOptions) {
    // Keep smooth motion pending so intermediate scroll frames can be exercised.
    if (options.behavior !== 'smooth') this.scrollTop = options.top ?? 0;
  });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++nextAnimationFrameId;
    const timer = setTimeout(() => {
      if (!animationFrames.delete(id)) return;
      callback(performance.now());
    }, 0);
    animationFrames.set(id, { callback, timer });
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    const frame = animationFrames.get(id);
    if (!frame) return;
    clearTimeout(frame.timer);
    animationFrames.delete(id);
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: scrollTo });
});
afterEach(() => {
  resetExpandedPromptsForTests();
  rootScreenShift = 0;
  vi.useRealTimers();
  cleanup();
  window.localStorage.removeItem('tb-chat:dismissed-prompt:reading');
  for (const frame of animationFrames.values()) clearTimeout(frame.timer);
  animationFrames.clear();
  restoreVisualViewport?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resizeCallbacks.clear();
  resizeTargets.clear();
  scrollHeightRowCountOverride = undefined;
});

function advanceNextFrame(at: number) {
  const first = animationFrames.entries().next().value as [number, { callback: FrameRequestCallback; timer: ReturnType<typeof setTimeout> }] | undefined;
  if (!first) throw new Error('No animation frame is pending.');
  clearTimeout(first[1].timer);
  animationFrames.delete(first[0]);
  act(() => first[1].callback(at));
}

function setup(records = initialRows, renderMessage?: TightbeamChatProps['renderMessage'], scrollPinnedPrompts = false,
  longPromptClamp = false) {
  const runtime = new ReadingRuntime();
  runtime.state = { ...runtime.state, records };
  render(<TightbeamChat sessionKey="reading" adapter={{ open: () => runtime }} renderMessage={renderMessage}
    scrollPinnedPrompts={scrollPinnedPrompts} longPromptClamp={longPromptClamp} />);
  scrollTo.mockClear();
  return { runtime, box: screen.getByRole('log'), input: screen.getByRole('textbox') as HTMLTextAreaElement };
}
function readAt(box: HTMLElement, position: number) {
  fireEvent.wheel(box, { deltaY: -100 });
  box.scrollTop = position;
  fireEvent.scroll(box);
  fireEvent(box, new Event('scrollend'));
}
function targetForPreview(): HTMLElement | null {
  const targetId = screen.getByRole('button', { name: 'Jump to user prompt' }).getAttribute('aria-controls');
  return targetId ? document.getElementById(targetId) : null;
}
function notifyResizeObservers() {
  act(() => {
    for (const callback of resizeCallbacks) callback([], {} as ResizeObserver);
  });
}
function notifyResizeObserver(target: Element) {
  act(() => {
    for (const callback of resizeCallbacks) {
      if (resizeTargets.get(callback)?.has(target)) callback([], {} as ResizeObserver);
    }
  });
}

describe('conversation reading position', () => {
  it('uses Tab from outside the composer to focus it at the end of the draft and leaves Tab inside alone', () => {
    const { box, input } = setup();
    fireEvent.change(input, { target: { value: 'preserve this draft' } });
    input.setSelectionRange(3, 3);
    box.focus();

    expect(fireEvent.keyDown(box, { key: 'Tab' })).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(input.value.length);
    expect(input.selectionEnd).toBe(input.value.length);
    expect(input.value).toBe('preserve this draft');

    input.setSelectionRange(4, 4);
    expect(fireEvent.keyDown(input, { key: 'Tab' })).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(4);
    expect(input.value).toBe('preserve this draft');
  });

  it('handles navigation from an unfocused standalone page and after focus returns to the body', () => {
    const { box, input } = setup();
    box.closest('.tb-chat')!.parentElement!.setAttribute('data-chat-standalone', '');
    expect(document.activeElement).toBe(document.body);
    const bottom = box.scrollHeight - box.clientHeight;

    expect(fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true })).toBe(false);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: bottom - 72, behavior: 'smooth' });
    expect(document.activeElement).toBe(document.body);
    expect(fireEvent.keyDown(document.body, { key: 'Tab' })).toBe(false);
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: 'body focus keeps the draft' } });
    input.blur();
    expect(document.activeElement).toBe(document.body);
    expect(fireEvent.keyDown(document.body, { key: 'j', ctrlKey: true })).toBe(false);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: bottom, behavior: 'smooth' });
    expect(input.value).toBe('body focus keeps the draft');
  });

  it('does not take body shortcuts from an embedded host until interaction is inside Chat', () => {
    const runtime = new ReadingRuntime();
    runtime.state = { ...runtime.state, records: initialRows };
    const view = render(<><button type="button">Host action</button>
      <TightbeamChat sessionKey="reading" adapter={{ open: () => runtime }} /></>);
    scrollTo.mockClear();
    expect(document.activeElement).toBe(document.body);

    expect(fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true })).toBe(true);
    expect(scrollTo).not.toHaveBeenCalled();

    fireEvent.pointerDown(view.container.querySelector('.tb-chat')!);
    expect(fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true })).toBe(false);
    expect(scrollTo).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(screen.getByRole('button', { name: 'Host action' }));
    expect(fireEvent.keyDown(document.body, { key: 'j', ctrlKey: true })).toBe(true);
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it('leaves reverse Tab native while sending forward Tab to the composer', () => {
    const { box, input } = setup();
    const hostLink = document.createElement('a');
    hostLink.href = '#host';
    document.body.insertBefore(hostLink, box.closest('.tb-chat')!.parentElement);
    box.focus();

    expect(fireEvent.keyDown(box, { key: 'Tab', shiftKey: true })).toBe(true);
    expect(document.activeElement).toBe(box);
    expect(fireEvent.keyDown(box, { key: 'Tab' })).toBe(false);
    expect(document.activeElement).toBe(input);
    hostLink.remove();
  });

  for (const focusTarget of ['transcript', 'composer'] as const) {
    it.each([
      ['j', 72], ['k', -72], ['u', -255], ['d', 255],
    ] as const)(`handles Ctrl+%s with focus in the ${focusTarget} without changing the draft`, (key, amount) => {
      const { box, input } = setup();
      readAt(box, 600);
      fireEvent.change(input, { target: { value: 'keyboard scrolling keeps this' } });
      const target = focusTarget === 'composer' ? input : box;
      target.focus();
      const start = box.scrollTop;
      const expected = Math.max(0, Math.min(box.scrollHeight - box.clientHeight, start + amount));

      expect(fireEvent.keyDown(target, { key, ctrlKey: true })).toBe(false);
      expect(scrollTo).toHaveBeenLastCalledWith({ top: expected, behavior: 'smooth' });
      expect(input.value).toBe('keyboard scrolling keeps this');
    });
  }

  it('continues repeated Ctrl+K movement from the pending smooth-scroll destination', () => {
    const { box, input } = setup();
    readAt(box, 900);
    fireEvent.change(input, { target: { value: 'repeat without editing' } });
    input.focus();
    const start = box.scrollTop;

    fireEvent.keyDown(input, { key: 'k', ctrlKey: true });
    fireEvent.keyDown(input, { key: 'k', ctrlKey: true, repeat: true });

    expect(scrollTo).toHaveBeenNthCalledWith(1, { top: start - 72, behavior: 'smooth' });
    expect(scrollTo).toHaveBeenNthCalledWith(2, { top: start - 144, behavior: 'smooth' });
    expect(input.value).toBe('repeat without editing');
  });

  it.each([true, false])('top-anchors a tall reply with a strip of earlier content visible (prior prompt=%s)', priorPrompt => {
    extraBottomSpace = 178;
    const history = priorPrompt ? initialRows : initialRows.map(record => ({ ...record,
      role: 'assistant' as const, sender: 'assistant' }));
    const { runtime, box } = setup(history);
    rowHeightOverrides.set('message-20', 320);
    const reply = { ...message(20), role: 'assistant' as const, sender: 'assistant' };
    act(() => runtime.publish({ records: [...history, reply] }));

    const firstRow = screen.getByText('Message 20').closest<HTMLElement>('article')!;
    const previousRow = box.querySelector<HTMLElement>('[data-scroll-key="message-19"]')!;
    advanceNextFrame(performance.now() + 300);

    expect(firstRow.getBoundingClientRect().top).toBeCloseTo(box.getBoundingClientRect().top + expectedReplyTopInset);
    expect(previousRow.querySelector<HTMLElement>('.tb-chat-bubble-body')!.getBoundingClientRect().bottom)
      .toBeCloseTo(box.getBoundingClientRect().top + expectedVisibleMessageTail);
    expect(previousRow.getBoundingClientRect().bottom).toBeGreaterThan(box.getBoundingClientRect().top);
    expect(previousRow.getBoundingClientRect().bottom).toBeLessThan(firstRow.getBoundingClientRect().top);
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();

    const anchoredScrollTop = box.scrollTop;
    const laterMessages = [receivedMessage(21), receivedMessage(22), receivedMessage(23), receivedMessage(24)];
    act(() => runtime.publish({ records: [...runtime.state.records, ...laterMessages] }));
    expect(box.scrollTop).toBe(anchoredScrollTop);
    expect(firstRow.getBoundingClientRect().top).toBeCloseTo(box.getBoundingClientRect().top + expectedReplyTopInset);
    expect(previousRow.querySelector<HTMLElement>('.tb-chat-bubble-body')!.getBoundingClientRect().bottom)
      .toBeCloseTo(box.getBoundingClientRect().top + expectedVisibleMessageTail);
    expect(screen.getByRole('button', { name: /^[1-9]\d* unseen messages?$/ })).toBeTruthy();
  });

  it('with scroll-pinned prompts, places a tall reply below where its prompt settles at the pin line', () => {
    extraBottomSpace = 178;
    const { runtime, box } = setup(initialRows, undefined, true);
    rowHeightOverrides.set('message-20', 320);
    const reply = { ...message(20), role: 'assistant' as const, sender: 'assistant' };
    act(() => runtime.publish({ records: [...initialRows, reply] }));
    advanceNextFrame(performance.now() + 300);
    fireEvent.scroll(box);

    const chat = box.closest<HTMLElement>('.tb-chat')!;
    const prompt = box.querySelector<HTMLElement>('[data-scroll-key="message-19"]')!;
    const firstReply = box.querySelector<HTMLElement>('[data-scroll-key="message-20"]')!;
    const viewportTop = box.getBoundingClientRect().top;
    const promptBounds = prompt.getBoundingClientRect();
    // The prompt's card sets the pinned bottom. The reply starts below it, and parked there
    // the card is what the reader sees.
    const card = prompt.querySelector<HTMLElement>('.tb-chat-pinned-card')!;
    expect(chat.querySelector('.tb-chat-latest-user-prompt')).toBeNull();
    expect(promptBounds.bottom).toBeCloseTo(viewportTop + 10 + pinnedCardHeight);
    expect(firstReply.getBoundingClientRect().top).toBeGreaterThan(promptBounds.bottom);
    expect(card.hasAttribute('data-pinned')).toBe(true);
    expect(card.getBoundingClientRect().top).toBeCloseTo(viewportTop + 10);
  });

  it.each([false, true])('keeps the prompt tail and first reply line below top overlays (runtime notice=%s)', runtimeNoticeVisible => {
    extraBottomSpace = 178;
    latestPromptOverlayHeight = 60;
    const { runtime, box } = setup();
    const chat = box.closest<HTMLElement>('.tb-chat')!;
    if (runtimeNoticeVisible) act(() => runtime.publish({ loadingOlder: true }));
    rowHeightOverrides.set('message-20', 320);
    const reply = { ...message(20), role: 'assistant' as const, sender: 'assistant' };
    act(() => runtime.publish({ records: [...initialRows, reply] }));
    advanceNextFrame(performance.now() + 300);
    fireEvent.scroll(box);

    const chip = chat.querySelector<HTMLElement>('.tb-chat-latest-user-prompt');
    const prompt = box.querySelector<HTMLElement>('[data-scroll-key="message-19"]')!;
    const firstReply = box.querySelector<HTMLElement>('[data-scroll-key="message-20"]')!;
    const viewportBounds = box.getBoundingClientRect();
    const promptBounds = prompt.getBoundingClientRect();
    const replyBounds = firstReply.getBoundingClientRect();
    const unobscuredTop = runtimeNoticeVisible ? chat.querySelector<HTMLElement>('.tb-chat-runtime-notice')!.getBoundingClientRect().bottom
      : viewportBounds.top;
    expect(chip).toBeNull();
    const promptBody = prompt.querySelector<HTMLElement>('.tb-chat-bubble-body')!;
    expect(promptBody.getBoundingClientRect().bottom).toBeCloseTo(unobscuredTop + expectedVisibleMessageTail);
    expect(promptBounds.bottom).toBeLessThan(replyBounds.top);
    expect(replyBounds.top).toBeCloseTo(unobscuredTop + expectedReplyTopInset);
  });

  it('keeps the answered prompt text tail visible when a tall reply is anchored', () => {
    extraBottomSpace = 178;
    const history = initialRows.slice(-2);
    const { runtime, box } = setup(history);
    rowHeightOverrides.set('message-20', 320);
    const reply = { ...message(20), role: 'assistant' as const, sender: 'assistant' };
    act(() => runtime.publish({ records: [...history, reply] }));
    advanceNextFrame(performance.now() + 300);

    const viewportBounds = box.getBoundingClientRect();
    const prompt = box.querySelector<HTMLElement>('[data-scroll-key="message-19"]')!;
    const promptBody = prompt.querySelector<HTMLElement>('.tb-chat-bubble-body')!;
    const replyRow = box.querySelector<HTMLElement>('[data-scroll-key="message-20"]')!;
    expect(promptBody.getBoundingClientRect().bottom).toBeCloseTo(viewportBounds.top + expectedVisibleMessageTail);
    expect(replyRow.getBoundingClientRect().top).toBeCloseTo(viewportBounds.top + expectedReplyTopInset);
  });

  it('suppresses an older prompt chip during top anchoring while keeping the answered prompt tail visible', () => {
    extraBottomSpace = 178;
    const history = initialRows.slice(-2);
    const { runtime, box } = setup(history);
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();
    rowHeightOverrides.set('message-20', 320);
    const reply = { ...message(20), role: 'assistant' as const, sender: 'assistant' };
    act(() => runtime.publish({ records: [...history, reply] }));

    advanceNextFrame(performance.now() + 100);
    latestPromptOverlayHeight = 60;
    fireEvent.scroll(box);

    const chip = box.parentElement!.querySelector<HTMLElement>('.tb-chat-latest-user-prompt');
    expect(chip).toBeNull();
    advanceNextFrame(performance.now() + 300);

    const promptTail = box.querySelector<HTMLElement>('[data-scroll-key="message-19"]')!;
    const firstReply = box.querySelector<HTMLElement>('[data-scroll-key="message-20"]')!;
    const viewportBounds = box.getBoundingClientRect();
    expect(promptTail.querySelector<HTMLElement>('.tb-chat-bubble-body')!.getBoundingClientRect().bottom)
      .toBeCloseTo(viewportBounds.top + expectedVisibleMessageTail);
    expect(promptTail.getBoundingClientRect().bottom).toBeLessThan(firstReply.getBoundingClientRect().top);
    expect(firstReply.getBoundingClientRect().top).toBeCloseTo(viewportBounds.top + expectedReplyTopInset);
  });

  it('keeps the answered prompt visible without an older chip during reduced-motion anchoring', async () => {
    extraBottomSpace = 178;
    reducedMotion = true;
    const history = initialRows.slice(-2);
    const { runtime, box } = setup(history);
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();
    rowHeightOverrides.set('message-20', 320);
    const reply = { ...message(20), role: 'assistant' as const, sender: 'assistant' };
    act(() => runtime.publish({ records: [...history, reply] }));

    advanceNextFrame(performance.now() + 300);
    const firstReply = box.querySelector<HTMLElement>('[data-scroll-key="message-20"]')!;
    expect(firstReply.getBoundingClientRect().top).toBeCloseTo(box.getBoundingClientRect().top + expectedReplyTopInset);
    expect(animationFrames.size).toBe(0);

    latestPromptOverlayHeight = 60;
    box.dispatchEvent(new Event('scroll', { bubbles: true }));
    await waitFor(() => {
      const chip = box.parentElement!.querySelector<HTMLElement>('.tb-chat-latest-user-prompt');
      expect(chip).toBeNull();
    });

    const promptTail = box.querySelector<HTMLElement>('[data-scroll-key="message-19"]')!;
    const viewportBounds = box.getBoundingClientRect();
    expect(promptTail.querySelector<HTMLElement>('.tb-chat-bubble-body')!.getBoundingClientRect().bottom)
      .toBeCloseTo(viewportBounds.top + expectedVisibleMessageTail);
    expect(firstReply.getBoundingClientRect().top).toBeCloseTo(viewportBounds.top + expectedReplyTopInset);
    expect(animationFrames.size).toBe(0);
    expect(scrollTo).toHaveBeenNthCalledWith(1, { top: expect.any(Number), behavior: 'instant' });
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it.each([
    { composerHidden: false, bottomSpace: 178, shouldTopAnchor: true },
    { composerHidden: true, bottomSpace: 94, shouldTopAnchor: false },
  ])('measures tall replies in the unobscured area with composer hidden=$composerHidden', ({ composerHidden, bottomSpace, shouldTopAnchor }) => {
    extraBottomSpace = bottomSpace;
    const { runtime, box } = setup();
    if (composerHidden) box.parentElement!.classList.add('tb-chat-host-composer-hidden');
    rowHeightOverrides.set('message-20', 200);
    const reply = { ...message(20), role: 'assistant' as const, sender: 'assistant' };
    act(() => runtime.publish({ records: [...initialRows, reply] }));
    const row = screen.getByText('Message 20').closest<HTMLElement>('article')!;
    advanceNextFrame(performance.now() + 300);

    if (shouldTopAnchor) {
      expect(row.getBoundingClientRect().top).toBeCloseTo(box.getBoundingClientRect().top + expectedReplyTopInset);
      expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
    } else {
      expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
      expect(row.getBoundingClientRect().bottom).toBeLessThan(
        box.getBoundingClientRect().bottom - 60,
      );
    }
  });

  it.each([true, false])('keeps a streaming height change continuous with scroll-pinned prompts=%s', pinned => {
    extraBottomSpace = 94;
    rowHeightOverrides.set('message-20', 30);
    const { runtime, box } = setup(initialRows, undefined, pinned);
    const prompt = initialRows.at(-1)!;
    const activeTurn = createTurnProvenance({
      seq: 20, sessionKey: 'reading', messageId: prompt.id, origin: 'user:person',
      status: 'running', triggerSource: 'human', raw: { seq: 20, origin: 'user:person' },
    }, [prompt], 'person', 'person');
    const reply = { ...message(20), role: 'assistant' as const, sender: 'assistant', replyToMessageId: prompt.id };
    act(() => runtime.publish({ activityTurnStateAvailable: true, activeTurn, records: [...initialRows, reply] }));
    for (let frame = 0; frame < 8 && animationFrames.size > 0; frame++) {
      advanceNextFrame(performance.now() + 300 + frame * 300);
    }
    const beforeGrowth = box.scrollTop;
    rowHeightOverrides.set('message-20', 65);
    act(() => runtime.publish({ records: [...initialRows, { ...reply, content: 'More streamed text' }] }));

    const bottom = box.scrollHeight - box.clientHeight;
    expect(bottom).toBeGreaterThan(beforeGrowth);
    expect(box.scrollTop).toBe(pinned ? beforeGrowth : bottom);
    if (pinned) {
      const intermediateFrame = performance.now() + 60;
      for (let frame = 0; frame < 8 && box.scrollTop === beforeGrowth && animationFrames.size > 0; frame++) {
        advanceNextFrame(intermediateFrame);
      }
      expect(box.scrollTop).toBeGreaterThan(beforeGrowth);
      expect(box.scrollTop).toBeLessThan(bottom);
      for (let frame = 0; frame < 8 && animationFrames.size > 0; frame++) {
        advanceNextFrame(performance.now() + 300 + frame * 300);
      }
      expect(box.scrollTop).toBe(bottom);
    }
  });

  it.each([false, true])('reconciles keyboard resize during streaming with a glide in flight=%s', inFlight => {
    viewportHeight = 874;
    const visualViewport = installVisualViewport(874);
    rowHeightOverrides.set('message-20', 30);
    const { runtime, box } = setup(initialRows, undefined, true);
    const prompt = initialRows.at(-1)!;
    const activeTurn = createTurnProvenance({
      seq: 20, sessionKey: 'reading', messageId: prompt.id, origin: 'user:person',
      status: 'running', triggerSource: 'human', raw: { seq: 20, origin: 'user:person' },
    }, [prompt], 'person', 'person');
    const reply = { ...message(20), role: 'assistant' as const, sender: 'assistant', replyToMessageId: prompt.id };
    act(() => runtime.publish({ activityTurnStateAvailable: true, activeTurn, records: [...initialRows, reply] }));
    for (let frame = 0; frame < 8 && animationFrames.size > 0; frame++) {
      advanceNextFrame(performance.now() + 300 + frame * 300);
    }
    const oldBottom = box.scrollTop;
    if (inFlight) {
      rowHeightOverrides.set('message-20', 65);
      act(() => runtime.publish({ records: [...initialRows, { ...reply, content: 'More streamed text' }] }));
      expect(box.scrollTop).toBe(oldBottom);
      expect(box.scrollHeight - box.clientHeight).toBeGreaterThan(oldBottom);
    }

    act(() => visualViewport.resizeTo(529));
    const keyboardBottom = box.scrollHeight - box.clientHeight;
    expect(keyboardBottom).toBeGreaterThan(oldBottom);
    expect(box.scrollTop).toBe(keyboardBottom);
    for (let frame = 0; frame < 8 && animationFrames.size > 0; frame++) {
      advanceNextFrame(performance.now() + 300 + frame * 300);
    }
    expect(box.scrollTop).toBe(keyboardBottom);
    act(() => visualViewport.resizeTo(874));
    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
  });

  it('follows a streaming reply until it fills the unobscured area, then holds its top', () => {
    extraBottomSpace = 178;
    const { runtime, box } = setup();
    const activeTurn = createTurnProvenance({
      seq: 20, sessionKey: 'reading', messageId: initialRows.at(-1)!.id, origin: 'agent:other',
      status: 'running', triggerSource: 'agent', raw: { seq: 20, origin: 'agent:other' },
    }, [initialRows.at(-1)!], 'person', 'person');
    const reply = { ...message(20), role: 'assistant' as const, sender: 'assistant' };
    act(() => runtime.publish({ activityTurnStateAvailable: true, activeTurn, records: [...initialRows, reply] }));
    for (let frame = 0; frame < 8 && animationFrames.size > 0; frame++) {
      advanceNextFrame(performance.now() + 300 + frame * 300);
    }
    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);

    rowHeightOverrides.set('message-20', 320);
    act(() => runtime.publish({ records: [...initialRows, { ...reply, content: 'A longer reply' }] }));
    for (let frame = 0; frame < 8 && animationFrames.size > 0; frame++) {
      advanceNextFrame(performance.now() + 300 + frame * 300);
    }
    const row = box.querySelector<HTMLElement>('[data-scroll-key="message-20"]')!;
    const anchoredTop = row.getBoundingClientRect().top;
    const anchoredScrollTop = box.scrollTop;
    expect(anchoredTop).toBeCloseTo(box.getBoundingClientRect().top + expectedReplyTopInset);

    rowHeightOverrides.set('message-20', 420);
    act(() => runtime.publish({ records: [...initialRows, { ...reply, content: 'The reply continues growing' }] }));
    expect(box.scrollTop).toBe(anchoredScrollTop);
    expect(row.getBoundingClientRect().top).toBe(anchoredTop);
    act(() => runtime.publish({ activeTurn: undefined }));
    expect(row.getBoundingClientRect().top).toBe(anchoredTop);
  });

  it('top-anchors a tall reply instantly when reduced motion is enabled', () => {
    extraBottomSpace = 178;
    reducedMotion = true;
    const { runtime, box } = setup();
    rowHeightOverrides.set('message-20', 320);
    const reply = { ...message(20), role: 'assistant' as const, sender: 'assistant' };

    act(() => runtime.publish({ records: [...initialRows, reply] }));
    advanceNextFrame(performance.now() + 300);

    const row = box.querySelector<HTMLElement>('[data-scroll-key="message-20"]')!;
    expect(animate).not.toHaveBeenCalled();
    expect(scrollTo).toHaveBeenLastCalledWith({ top: box.scrollTop, behavior: 'instant' });
    expect(row.getBoundingClientRect().top).toBeCloseTo(box.getBoundingClientRect().top + expectedReplyTopInset);
  });

  it('retargets an active bottom glide when a separate short reply arrives before it settles', () => {
    extraBottomSpace = 178;
    const { runtime, box } = setup();
    const firstReply = { ...message(20), role: 'assistant' as const, sender: 'assistant' };
    const activeTurn = createTurnProvenance({
      seq: 20, sessionKey: 'reading', messageId: initialRows.at(-1)!.id, origin: 'agent:other',
      status: 'running', triggerSource: 'agent', raw: { seq: 20, origin: 'agent:other' },
    }, [initialRows.at(-1)!], 'person', 'person');
    act(() => runtime.publish({ activityTurnStateAvailable: true, activeTurn, records: [...initialRows, firstReply] }));

    advanceNextFrame(performance.now() + 100);
    const firstBottom = box.scrollHeight - box.clientHeight;
    expect(box.scrollTop).toBeGreaterThan(0);
    expect(box.scrollTop).toBeLessThan(firstBottom);

    // The first turn settles before its scroll glide completes. That locks the
    // first reply's target while leaving the arrival animation in flight.
    act(() => runtime.publish({ activeTurn: undefined }));
    const secondReply = { ...message(21), role: 'assistant' as const, sender: 'assistant' };
    act(() => runtime.publish({ records: [...runtime.state.records, secondReply] }));
    const secondBottom = box.scrollHeight - box.clientHeight;
    expect(box.scrollTop).toBeLessThan(secondBottom);

    for (let frame = 0; frame < 8 && animationFrames.size > 0; frame++) {
      advanceNextFrame(performance.now() + 300 + frame * 300);
    }
    expect(box.scrollTop).toBe(secondBottom);
  });

  it('starts a fresh arrival after a short reply settles and leaves later arrivals unseen after anchoring tall', () => {
    extraBottomSpace = 178;
    const { runtime, box } = setup();
    const firstReply = { ...message(20), role: 'assistant' as const, sender: 'assistant' };
    const activeTurn = createTurnProvenance({
      seq: 20, sessionKey: 'reading', messageId: initialRows.at(-1)!.id, origin: 'agent:other',
      status: 'running', triggerSource: 'agent', raw: { seq: 20, origin: 'agent:other' },
    }, [initialRows.at(-1)!], 'person', 'person');
    act(() => runtime.publish({ activityTurnStateAvailable: true, activeTurn, records: [...initialRows, firstReply] }));
    for (let frame = 0; frame < 8 && animationFrames.size > 0; frame++) {
      advanceNextFrame(performance.now() + 300 + frame * 300);
    }
    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    act(() => runtime.publish({ activeTurn: undefined }));

    const secondReply = { ...message(21), role: 'assistant' as const, sender: 'assistant' };
    act(() => runtime.publish({ records: [...runtime.state.records, secondReply] }));
    for (let frame = 0; frame < 8 && animationFrames.size > 0; frame++) {
      advanceNextFrame(performance.now() + 300 + frame * 300);
    }
    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);

    rowHeightOverrides.set('message-22', 320);
    const tallReply = { ...message(22), role: 'assistant' as const, sender: 'assistant' };
    act(() => runtime.publish({ records: [...runtime.state.records, tallReply] }));
    for (let frame = 0; frame < 8 && animationFrames.size > 0; frame++) {
      advanceNextFrame(performance.now() + 300 + frame * 300);
    }
    const tallReplyRow = box.querySelector<HTMLElement>('[data-scroll-key="message-22"]')!;
    expect(tallReplyRow.getBoundingClientRect().top).toBeCloseTo(box.getBoundingClientRect().top + expectedReplyTopInset);

    const anchoredScrollTop = box.scrollTop;
    const laterReply = { ...message(23), role: 'assistant' as const, sender: 'assistant' };
    act(() => runtime.publish({ records: [...runtime.state.records, laterReply] }));
    expect(box.scrollTop).toBe(anchoredScrollTop);
    expect(screen.getByRole('button', { name: /^[1-9]\d* unseen messages?$/ })).toBeTruthy();
  });

  it.each(['an unsolicited reply', 'a reply after sending'] as const)(
    'keeps Scroll to bottom hidden during %s while following the newest end', scenario => {
      const { runtime, box } = setup();
      const latestButton = () => screen.queryByRole('button', { name: latestButtonName });
      let replyId = 20;
      if (scenario === 'a reply after sending') {
        const send = { sessionKey: 'reading', clientMessageId: 'c_reply_flash', deviceId: 'browser',
          content: 'A local prompt before the reply.', status: 'accepted' as const,
          submittedAt: '2026-10-23T00:00:00Z', reconciled: false,
          hostSend: { lifetimeId: 'host-bridge', attempt: 1 } };
        act(() => runtime.publish({ sends: [send] }));
        const ownMessage = { ...message(20), content: send.content, deviceId: send.deviceId,
          clientMessageId: send.clientMessageId };
        act(() => runtime.publish({ records: [...initialRows, ownMessage] }));
        expect(latestButton()).toBeNull();
        const sendingControl = box.parentElement!.querySelector<HTMLElement>('.tb-chat-scroll-latest');
        expect(sendingControl?.dataset.scrollControlHidden).toBe('true');
        expect(sendingControl?.getAttribute('aria-hidden')).toBe('true');
        expect(sendingControl?.tabIndex).toBe(-1);
        for (let frame = 0; frame < 8 && animationFrames.size > 0; frame++) {
          advanceNextFrame(performance.now() + 300 + frame * 300);
          expect(latestButton()).toBeNull();
        }
        replyId++;
      }
      expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);

      const reply = { ...message(replyId), role: 'assistant' as const, sender: 'assistant' };
      const preceding = runtime.state.records.at(-1)!;
      const activeTurn = createTurnProvenance({
        seq: replyId, sessionKey: 'reading', messageId: preceding.id, origin: 'agent:other',
        status: 'running', triggerSource: 'agent', raw: { seq: replyId, origin: 'agent:other' },
      }, [preceding], 'person', 'person');
      act(() => runtime.publish({ activityTurnStateAvailable: true, activeTurn,
        records: [...runtime.state.records, reply] }));

      expect(latestButton()).toBeNull();
      const suppressedControl = box.parentElement!.querySelector<HTMLElement>('.tb-chat-scroll-latest');
      expect(suppressedControl?.dataset.scrollControlHidden).toBe('true');
      expect(suppressedControl?.getAttribute('aria-hidden')).toBe('true');
      expect(suppressedControl?.tabIndex).toBe(-1);
      advanceNextFrame(performance.now() + 100);
      fireEvent.scroll(box);
      expect(latestButton()).toBeNull();
      for (let frame = 0; frame < 8 && animationFrames.size > 0; frame++) {
        advanceNextFrame(performance.now() + 300 + frame * 300);
        expect(latestButton()).toBeNull();
      }
      expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    });

  it('keeps Scroll to bottom visible for a reply received while the reader is scrolled up', () => {
    const { runtime, box } = setup();
    readAt(box, 600);
    expect(box.scrollHeight - box.clientHeight - box.scrollTop).toBeGreaterThan(100);
    const reply = { ...message(20), role: 'assistant' as const, sender: 'assistant' };
    const activeTurn = createTurnProvenance({
      seq: 20, sessionKey: 'reading', messageId: initialRows.at(-1)!.id, origin: 'agent:other',
      status: 'running', triggerSource: 'agent', raw: { seq: 20, origin: 'agent:other' },
    }, [initialRows.at(-1)!], 'person', 'person');
    const chosenPosition = box.scrollTop;
    act(() => runtime.publish({ activityTurnStateAvailable: true, activeTurn, records: [...initialRows, reply] }));

    expect(box.scrollTop).toBe(chosenPosition);
    expect(screen.getByRole('button', { name: latestButtonName })).toBeTruthy();
  });

  it.each([
    { label: 'fits', fraction: 0.3, shouldAnchor: false },
    { label: 'overflows', fraction: 0.6, shouldAnchor: true },
  ])('treats messages published together as one arrival when the group $label', ({ fraction, shouldAnchor }) => {
    extraBottomSpace = 178;
    const { runtime, box } = setup();
    const top = box.getBoundingClientRect().top;
    const visibleBottom = box.parentElement!.querySelector<HTMLElement>('.tb-chat-composer')!.getBoundingClientRect().top;
    const visibleHeight = visibleBottom - top;
    rowHeightOverrides.set('message-20', visibleHeight * fraction);
    rowHeightOverrides.set('message-21', visibleHeight * fraction);
    const firstReply = { ...message(20), role: 'assistant' as const, sender: 'assistant' };
    const secondReply = { ...message(21), role: 'assistant' as const, sender: 'assistant' };
    act(() => runtime.publish({ records: [...initialRows, firstReply, secondReply] }));

    const firstRow = box.querySelector<HTMLElement>('[data-scroll-key="message-20"]')!;
    const secondRow = box.querySelector<HTMLElement>('[data-scroll-key="message-21"]')!;
    const groupHeight = secondRow.getBoundingClientRect().bottom - firstRow.getBoundingClientRect().top;
    expect(firstRow.getBoundingClientRect().height).toBeLessThan(visibleHeight);
    expect(groupHeight > visibleHeight).toBe(shouldAnchor);
    advanceNextFrame(performance.now() + 300);

    if (shouldAnchor) {
      expect(firstRow.getBoundingClientRect().top).toBeCloseTo(top + expectedReplyTopInset);
    } else {
      expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    }
  });

  it('keeps a following reader still for real reconnect catch-up, then animates the next live row', async () => {
    const fixture = createReconnectFixture();
    const { runtime, catchUpStarted, catchUpResponse, recoveryRows } = fixture;
    render(<TightbeamChat sessionKey="reading" adapter={{ open: () => runtime }} />);

    try {
      await screen.findByText('Message 19');
      await waitFor(() => expect(fixture.callbacks).toBeDefined());
      const box = screen.getByRole('log');
      expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
      expect(animate).not.toHaveBeenCalled();
      scrollTo.mockClear();

      const lostConnection = fixture.callbacks!;
      act(() => lostConnection.onDoubt('The live feed lost coverage.'));
      let rebuilding!: Promise<void>;
      act(() => { rebuilding = runtime.rebuild(); });
      await catchUpStarted.promise;
      expect(fixture.connectionCount).toBe(2);
      expect(runtime.getSnapshot().status).toBe('ready');
      expect(runtime.getSnapshot().records).toHaveLength(recoveryRows.length);

      await act(async () => {
        catchUpResponse.resolve({ records: [message(21)], oldestCursor: 'message-21',
          newestCursor: 'after:21', hasOlder: false, hasNewer: false, coverage: 'reading' });
        await rebuilding;
      });

      expect(box.querySelector('[data-record-key="message-21"]')).toBeTruthy();
      expect(animate).not.toHaveBeenCalled();
      expect(scrollTo).toHaveBeenLastCalledWith({ top: box.scrollHeight - box.clientHeight, behavior: 'instant' });
      expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);

      const liveCallbacks = fixture.callbacks!;
      vi.spyOn(performance, 'now').mockReturnValue(1000);
      act(() => liveCallbacks.onNotice({ operation: 'upsert', record: message(22) }));
      expect(animate).toHaveBeenCalledTimes(1);
      expect(animate.mock.contexts[0]).toBe(screen.getByText('Message 22').closest('article'));
      advanceNextFrame(1300);
      expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    } finally {
      runtime.dispose();
    }
  });

  it('keeps a scrolled-up reader anchored through real reconnect catch-up', async () => {
    const fixture = createReconnectFixture();
    const { runtime, catchUpStarted, catchUpResponse, recoveryRows } = fixture;
    render(<TightbeamChat sessionKey="reading" adapter={{ open: () => runtime }} />);

    try {
      await screen.findByText('Message 19');
      await waitFor(() => expect(fixture.callbacks).toBeDefined());
      const box = screen.getByRole('log');
      expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
      readAt(box, 460);
      const chosenPosition = box.scrollTop;
      expect(chosenPosition).toBe(460);
      expect(animate).not.toHaveBeenCalled();
      scrollTo.mockClear();

      const lostConnection = fixture.callbacks!;
      act(() => lostConnection.onDoubt('The live feed lost coverage.'));
      let rebuilding!: Promise<void>;
      act(() => { rebuilding = runtime.rebuild(); });
      await catchUpStarted.promise;
      expect(fixture.connectionCount).toBe(2);
      expect(runtime.getSnapshot().status).toBe('ready');
      expect(runtime.getSnapshot().records).toHaveLength(recoveryRows.length);

      await act(async () => {
        catchUpResponse.resolve({ records: [message(21)], oldestCursor: 'message-21',
          newestCursor: 'after:21', hasOlder: false, hasNewer: false, coverage: 'reading' });
        await rebuilding;
      });

      expect(box.querySelector('[data-record-key="message-21"]')).toBeTruthy();
      expect(animate).not.toHaveBeenCalled();
      expect(animationFrames.size).toBe(0);
      expect(scrollTo).not.toHaveBeenCalled();
      expect(box.scrollTop).toBe(chosenPosition);
    } finally {
      runtime.dispose();
    }
  });

  it('lets reader scrolling cancel an arrival and preserve the chosen place', () => {
    const { runtime, box } = setup();
    const startingBottom = box.scrollHeight - box.clientHeight;
    const startedAt = 1000;
    vi.spyOn(performance, 'now').mockReturnValue(startedAt);
    scrollTo.mockClear();

    act(() => runtime.publish({ records: [...initialRows, message(20)] }));
    advanceNextFrame(startedAt + 80);
    const movingPosition = box.scrollTop;
    expect(movingPosition).toBeGreaterThan(startingBottom);
    expect(movingPosition).toBeLessThan(box.scrollHeight - box.clientHeight);

    fireEvent.wheel(box, { deltaY: -40 });
    const chosenPosition = Math.max(0, box.scrollTop - 40);
    box.scrollTop = chosenPosition;
    fireEvent.scroll(box);
    expect(animate.mock.results[0].value.cancel).toHaveBeenCalledTimes(1);
    expect(animationFrames.size).toBe(0);

    act(() => runtime.publish({ records: [...runtime.state.records, message(21)] }));

    expect(box.scrollTop).toBe(chosenPosition);
    expect(animate).toHaveBeenCalledTimes(1);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('animates an own message while following and a new activity fold, but leaves a growing fold in place', () => {
    const own = setup();
    const startedAt = 1000;
    const clock = vi.spyOn(performance, 'now').mockReturnValue(startedAt);
    const send = { sessionKey: 'reading', clientMessageId: 'c_arrival', deviceId: 'browser', content: 'My new message',
      status: 'accepted' as const, submittedAt: '2026-10-23T00:00:00Z', reconciled: false,
      hostSend: { lifetimeId: 'host-bridge', attempt: 1 } };
    const ownStartingBottom = own.box.scrollHeight - own.box.clientHeight;
    act(() => own.runtime.publish({ sends: [send] }));
    const ownRow = document.querySelector('[data-scroll-key="local-c_arrival"]');
    expect(ownRow).toBeTruthy();
    expect(animate.mock.contexts[0]).toBe(ownRow);
    expect(own.box.scrollTop).toBe(ownStartingBottom);
    clock.mockReturnValue(startedAt + 44.5);
    act(() => own.runtime.publish({ records: [...initialRows, { ...message(20), content: send.content,
      deviceId: send.deviceId, clientMessageId: send.clientMessageId }] }));
    const canonicalRow = document.querySelector('[data-scroll-key="local-c_arrival"]');
    expect(canonicalRow).toBeTruthy();
    expect(canonicalRow).not.toBe(ownRow);
    expect(animate).toHaveBeenCalledTimes(2);
    expect(animate.mock.contexts[1]).toBe(canonicalRow);
    expect(animate.mock.results[0].value.cancel).toHaveBeenCalledTimes(1);
    expect(animate.mock.results[1].value.currentTime).toBe(44.5);
    advanceNextFrame(startedAt + 300);
    expect(own.box.scrollTop).toBe(own.box.scrollHeight - own.box.clientHeight);
    clock.mockRestore();
    cleanup();
    animate.mockClear();

    const activity = setup();
    const activeOwnerTurn = createTurnProvenance({
      seq: 20, sessionKey: 'reading', messageId: initialRows.at(-1)!.id, origin: 'user:person',
      status: 'running', triggerSource: 'human', raw: { seq: 20, origin: 'user:person' },
    }, [initialRows.at(-1)!], 'person', 'person');
    const first = { ...message(20), id: 'activity-1', sender: 'process:events', messageType: 'substrate',
      content: 'Quiet for 3 h · Assignment Alpha' };
    const second = { ...message(21), id: 'activity-2', sender: 'process:events', messageType: 'substrate',
      content: 'Quiet for 4 h · Assignment Beta' };
    act(() => activity.runtime.publish({ activityTurnStateAvailable: true, activeTurn: activeOwnerTurn,
      records: [...initialRows, first, second] }));
    const fold = document.querySelector('[data-activity-fold="true"]');
    expect(fold).toBeTruthy();
    expect(animate.mock.contexts.at(-1)).toBe(fold);
    expect(animate).toHaveBeenCalledTimes(1);

    const third = { ...message(22), id: 'activity-3', sender: 'process:events', messageType: 'substrate',
      content: 'Quiet for 5 h · Assignment Gamma' };
    act(() => activity.runtime.publish({ records: [...initialRows, first, second, third] }));
    expect(document.querySelector<HTMLElement>('[data-activity-fold="true"]')?.dataset.scrollKey)
      .toBe((fold as HTMLElement).dataset.scrollKey);
    expect(animate).toHaveBeenCalledTimes(1);
  });

  it('glides when short notices grow the existing bottom activity fold', () => {
    const { runtime, box } = setup();
    const activeOwnerTurn = createTurnProvenance({
      seq: 20, sessionKey: 'reading', messageId: initialRows.at(-1)!.id, origin: 'user:person',
      status: 'running', triggerSource: 'human', raw: { seq: 20, origin: 'user:person' },
    }, [initialRows.at(-1)!], 'person', 'person');
    const notice = (id: number) => ({ ...message(id), id: `activity-${id}`,
      sender: 'process:events', messageType: 'substrate', content: `One-line notice ${id}` });
    act(() => runtime.publish({ activityTurnStateAvailable: true, activeTurn: activeOwnerTurn,
      records: [...initialRows, notice(20), notice(21)] }));
    advanceNextFrame(performance.now() + 300);
    const fold = box.querySelector<HTMLElement>('[data-activity-fold="true"]')!;
    const before = box.scrollTop;
    const beforeBottom = box.scrollHeight - box.clientHeight;
    expect(before).toBe(beforeBottom);

    extraBottomSpace += 24;
    act(() => runtime.publish({ records: [...runtime.state.records, notice(22)] }));
    expect(box.querySelector('[data-activity-fold="true"]')).toBe(fold);
    expect(box.scrollHeight - box.clientHeight).toBe(beforeBottom + 24);
    expect(box.scrollTop).toBe(before);
    expect(animationFrames.size).toBeGreaterThan(0);
    advanceNextFrame(performance.now() + 300);
    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
  });

  it('does not jump when a second short bottom item arrives during a glide', () => {
    const startedAt = 1000;
    const clock = vi.spyOn(performance, 'now').mockReturnValue(startedAt);
    const { runtime, box } = setup();
    rowHeightOverrides.set('message-20', 24);
    rowHeightOverrides.set('message-21', 24);
    rowHeightOverrides.set('message-22', 24);
    const initialBottom = box.scrollTop;

    act(() => runtime.publish({ records: [...initialRows, message(20)] }));
    advanceNextFrame(startedAt + 120);
    const midway = box.scrollTop;
    expect(midway).toBeGreaterThan(initialBottom);
    expect(midway).toBeLessThan(box.scrollHeight - box.clientHeight);

    clock.mockReturnValue(startedAt + 120);
    act(() => runtime.publish({ records: [...runtime.state.records, message(21)] }));
    expect(box.scrollTop).toBe(midway);
    advanceNextFrame(startedAt + 120);
    expect(box.scrollTop).toBe(midway);
    advanceNextFrame(startedAt + 240);
    const secondMidway = box.scrollTop;
    clock.mockReturnValue(startedAt + 240);
    act(() => runtime.publish({ records: [...runtime.state.records, message(22)] }));
    expect(box.scrollTop).toBe(secondMidway);
    advanceNextFrame(startedAt + 240);
    expect(box.scrollTop).toBe(secondMidway);
    advanceNextFrame(startedAt + 480);
    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
  });

  it('does not reserve latest-control padding during an automatic bottom-arrival glide', () => {
    const startedAt = 1000;
    vi.spyOn(performance, 'now').mockReturnValue(startedAt);
    const { runtime, box } = setup();

    const notice = { ...message(20), sender: 'process:events', messageType: 'substrate',
      recordEventIds: ['notice-event-20'], content: 'One-line notice' };
    extraBottomSpace += 40;
    act(() => runtime.publish({ records: [...initialRows, notice] }));
    advanceNextFrame(startedAt + 120);
    fireEvent.scroll(box);
    expect(box.scrollTop).toBeLessThan(box.scrollHeight - box.clientHeight);
    // The control's visible state reserves 24px more bottom padding. Keeping
    // it absent during automatic follow prevents that space snapping away.
    expect(box.hasAttribute('data-latest-control-visible')).toBe(false);
    expect(box.parentElement?.querySelector<HTMLElement>('[data-scroll-latest]')?.dataset.scrollControlHidden).toBe('true');

    advanceNextFrame(startedAt + 300);
    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    expect(box.hasAttribute('data-latest-control-visible')).toBe(false);
  });

  it('stops bottom-follow while scrolling up and resumes it after a page reaches the bottom', () => {
    const { runtime, box, input } = setup();
    const bottom = box.scrollHeight - box.clientHeight;
    fireEvent.keyDown(box, { key: 'k', ctrlKey: true });
    expect(scrollTo).toHaveBeenLastCalledWith({ top: bottom - 72, behavior: 'smooth' });
    box.scrollTop = bottom - 72;
    fireEvent.scroll(box);
    expect(screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeTruthy();

    scrollTo.mockClear();
    act(() => runtime.publish({ records: [...initialRows, message(20)] }));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(box.scrollTop).toBe(bottom - 72);

    fireEvent.change(input, { target: { value: 'paging leaves the draft alone' } });
    input.focus();
    const newBottom = box.scrollHeight - box.clientHeight;
    fireEvent.keyDown(input, { key: 'd', ctrlKey: true });
    expect(scrollTo).toHaveBeenLastCalledWith({ top: newBottom, behavior: 'smooth' });
    box.scrollTop = newBottom;
    fireEvent.scroll(box);
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
    expect(input.value).toBe('paging leaves the draft alone');

    scrollTo.mockClear();
    act(() => runtime.publish({ records: [...runtime.state.records, message(21)] }));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(animate).toHaveBeenCalledTimes(1);
  });

  it('keeps an explicit short-range upward scroll away through a reconnect publication', () => {
    viewportHeight = 250;
    const { runtime, box } = setup(initialRows.slice(0, 3));
    expect(box.scrollHeight - box.clientHeight).toBe(58);

    readAt(box, 0);

    expect(box.scrollTop).toBe(0);
    scrollTo.mockClear();
    act(() => runtime.publish({ liveError: 'Firehose disconnected (close code 1002).', liveConnectionState: 'connected' }));
    expect(box.scrollTop).toBe(0);
    act(() => runtime.publish({ liveError: undefined, liveConnectionState: 'connected' }));

    expect(box.scrollTop).toBe(0);
    expect(screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeTruthy();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('keeps a short-range keyboard page-up away after its smooth target completes', () => {
    viewportHeight = 250;
    const { runtime, box } = setup(initialRows.slice(0, 3));
    expect(box.scrollHeight - box.clientHeight).toBe(58);

    fireEvent.keyDown(box, { key: 'k', ctrlKey: true });
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: 'smooth' });
    box.scrollTop = 0;
    fireEvent.scroll(box);
    scrollTo.mockClear();

    act(() => runtime.publish({ liveError: 'Firehose disconnected (close code 1002).', liveConnectionState: 'connected' }));

    expect(box.scrollTop).toBe(0);
    expect(screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeTruthy();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('releases a finished entrance without replaying it on ordinary rerenders', () => {
    const { runtime } = setup();
    act(() => runtime.publish({ records: [...initialRows, message(20)] }));
    const animation = animate.mock.results[0].value;
    act(() => animation.onfinish());
    act(() => runtime.publish({ agentDisplayName: 'Updated assistant' }));
    act(() => runtime.publish({ records: runtime.state.records.map(row => ({ ...row, rowVersion: 2 })) }));
    expect(animate).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Message 20')).toBeTruthy();
    cleanup();
    expect(animation.cancel).not.toHaveBeenCalled();
  });

  it('cancels an unfinished entrance when its row unmounts', () => {
    const { runtime } = setup();
    act(() => runtime.publish({ records: [...initialRows, message(20)] }));
    const animation = animate.mock.results[0].value;
    act(() => runtime.publish({ records: initialRows }));
    expect(animation.cancel).toHaveBeenCalledTimes(1);
  });

  it('keeps an away reader still without entrance motion for appended rows, history, refresh, and Sent rows', () => {
    const { runtime, box } = setup();
    expect(animate).not.toHaveBeenCalled();
    readAt(box, 600);
    act(() => runtime.publish({ records: [...initialRows, message(20)] }));
    expect(animate).not.toHaveBeenCalled();
    expect(box.scrollTop).toBe(600);
    expect(scrollTo).not.toHaveBeenCalled();
    act(() => runtime.publish({ records: [message(-1), ...runtime.state.records] }));
    act(() => runtime.publish({ records: runtime.state.records.map(row => ({ ...row, rowVersion: 2 })) }));
    expect(animate).not.toHaveBeenCalled();
    act(() => runtime.publish({ status: 'stale', generation: 2 }));
    act(() => runtime.publish({ status: 'ready', records: [...runtime.state.records, message(21)] }));
    expect(animate).not.toHaveBeenCalled();
    const send = { sessionKey: 'reading', clientMessageId: 'c_sent', deviceId: 'browser', content: 'A sent message',
      status: 'accepted' as const, submittedAt: '2026-10-23T00:00:00Z', reconciled: false };
    act(() => runtime.publish({ sends: [send] }));
    act(() => runtime.publish({ records: [...runtime.state.records, { ...message(22),
      content: send.content, deviceId: send.deviceId, clientMessageId: send.clientMessageId }] }));
    expect(animate).not.toHaveBeenCalled();
    expect(document.querySelector('[data-scroll-key="local-c_sent"]')).toBeTruthy();
    act(() => runtime.publish({ records: [...runtime.state.records, message(23)] }));
    expect(animate).not.toHaveBeenCalled();
  });

  it('animates only canonical human members of a new batch while keeping the latest content in the same frame', () => {
    const { runtime, box } = setup();
    readAt(box, box.scrollHeight - box.clientHeight - 40);
    scrollTo.mockClear();
    const carrier = { ...message(20), isBatchCarrier: true, sender: 'process:notifications', messageType: 'substrate', content: [
      '[batched notices: 2]', '', '[430] source=human sender=user:person cause=notice class=fyi',
      'A new human message', '', '[431] source=other sender=agent:helper session-key cause=notice class=fyi',
      'Nonhuman notice', '', 'coalesced by batch-format (2 notices)',
    ].join('\n') };
    act(() => runtime.publish({ records: [...initialRows, carrier, { ...message(21), content: 'A new human message' }] }));
    expect(animate).toHaveBeenCalledTimes(1);
    expect(animate.mock.contexts[0]).toBe(box.querySelector('[data-record-key="message-21"]'));
    expect(screen.queryByText('Nonhuman notice')).toBeNull();
    expect(scrollTo).not.toHaveBeenCalled();
    act(() => runtime.publish({ records: [...initialRows, { ...carrier, rowVersion: 2 }, { ...message(21), content: 'A new human message' }] }));
    expect(animate).toHaveBeenCalledTimes(1);
  });
  it('preserves the reader and draft through reconnect on a foreground return', async () => {
    const profile: TargetProfile = { identity: 'fixture:recovery', label: 'Recovery', capabilities: {
      newestTail: true, stableOlderCursor: true, retainedHistoryAcrossResets: true,
      orderedTransitions: true, snapshotCoverage: true, versionedNotices: true,
      humanSendDedupe: true, authoritativeTurnProvenance: true,
    } };
    let offline = false;
    let historyGate: Promise<void> | undefined;
    let releaseHistory = () => {};
    let records = initialRows;
    const connect = vi.fn(async () => {
      if (offline) throw new Error('Connection unavailable');
      return { close() {} };
    });
    const transport: ChatTransport = {
      currentIdentity: () => ({ principalKey: 'person', deviceId: 'browser' }),
      inspectTarget: async () => profile, openChanges: connect,
      readSession: async () => ({ sessionKey: 'reading', rowVersion: 1, displayName: 'Assistant', raw: {} }),
      readTail: async () => { await historyGate; return { records, hasOlder: false, oldestCursor: null, coverage: 'reading' }; },
      readOlder: async () => ({ records: [], hasOlder: false, oldestCursor: null, coverage: 'reading' }),
      proveCoverage: () => true,
      sendHuman: async () => { throw new Error('No send expected'); },
    };
    const runtime = createTightbeamAdapter(transport, profile).open('reading');
    const original = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    try {
      render(<TightbeamChat sessionKey="reading" adapter={{ open: () => runtime }} />);
      await act(async () => { await runtime.rebuild(); });
      const box = screen.getByRole('log');
      readAt(box, 600);
      const anchor = screen.getByText('Message 7').closest('article')!;
      const offset = anchor.getBoundingClientRect().top;
      const input = screen.getByRole('textbox') as HTMLTextAreaElement;
      input.focus();
      fireEvent.change(input, { target: { value: 'Keep this unsent draft' } });
      input.setSelectionRange(5, 5);
      visibility = 'hidden';
      fireEvent(document, new Event('visibilitychange'));
      offline = true;
      await act(async () => { await runtime.rebuild(); });
      expect(runtime.getSnapshot().status).toBe('ready');
      expect(screen.getByText('Message 7')).toBeTruthy();
      offline = false;
      records = [...initialRows, message(20)];
      historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
      visibility = 'visible';
      await act(async () => { fireEvent(document, new Event('visibilitychange')); });
      expect(connect).toHaveBeenCalledTimes(3);
      expect(runtime.getSnapshot().status).toBe('ready');
      expect(screen.queryByText('Message 20')).toBeNull();
      const reconnect = runtime.rebuild();
      await waitFor(() => expect(connect).toHaveBeenCalledTimes(3));
      expect(runtime.getSnapshot().status).toBe('ready');
      await act(async () => { releaseHistory(); await reconnect; });
      expect(runtime.getSnapshot().status).toBe('ready');
      expect(box.querySelector('[data-record-key="message-20"]')).toBeTruthy();
      expect(anchor.getBoundingClientRect().top).toBe(offset);
      expect(input.value).toBe('Keep this unsent draft');
      expect(input.selectionStart).toBe(5);
      expect(document.activeElement).toBe(input);
    } finally {
      runtime.dispose();
      if (original) Object.defineProperty(document, 'visibilityState', original);
      else Reflect.deleteProperty(document, 'visibilityState');
    }
  });

  it.each(['visibilitychange', 'pageshow', 'online'] as const)(
    'immediately supersedes closed-feed backoff after %s and keeps exponential retries',
    async (trigger) => {
      vi.useFakeTimers();
      const fixture = createReconnectFixture({
        failOpenAttempts: [2, 3, 4, 5],
        resolveCatchUpImmediately: true,
      });
      const { runtime } = fixture;
      const original = Object.getOwnPropertyDescriptor(document, 'visibilityState');
      let visibility: DocumentVisibilityState = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
      const waitForLiveError = (expected: string) => {
        if (runtime.getSnapshot().liveError === expected) return Promise.resolve();
        return new Promise<void>(resolve => {
          const unsubscribe = runtime.subscribe(() => {
            if (runtime.getSnapshot().liveError !== expected) return;
            unsubscribe();
            resolve();
          });
        });
      };

      try {
        render(<TightbeamChat sessionKey="reading" adapter={{ open: () => runtime }} />);
        await act(async () => { await runtime.rebuild(); });
        expect(runtime.getSnapshot().status).toBe('ready');
        expect(runtime.getSnapshot().records.map(record => record.id)).toEqual(
          fixture.recoveryRows.map(record => record.id));

        const firstFeed = fixture.callbacks!;
        act(() => firstFeed.onDoubt('The live feed disconnected.'));
        expect(fixture.closedConnectionCount).toBe(1);

        const secondFailure = waitForLiveError('Connection unavailable on attempt 2');
        await act(async () => {
          await vi.advanceTimersByTimeAsync(250);
          await secondFailure;
        });
        expect(fixture.connectionCount).toBe(2);
        expect(runtime.getSnapshot().records.map(record => record.id)).toEqual(
          fixture.recoveryRows.map(record => record.id));

        if (trigger === 'visibilitychange') {
          visibility = 'hidden';
          act(() => document.dispatchEvent(new Event('visibilitychange')));
          visibility = 'visible';
          const immediateFailure = waitForLiveError('Connection unavailable on attempt 3');
          await act(async () => {
            document.dispatchEvent(new Event('visibilitychange'));
            await immediateFailure;
          });
        } else if (trigger === 'pageshow') {
          visibility = 'hidden';
          act(() => window.dispatchEvent(new Event('pagehide')));
          visibility = 'visible';
          const immediateFailure = waitForLiveError('Connection unavailable on attempt 3');
          await act(async () => {
            window.dispatchEvent(new Event('pageshow'));
            await immediateFailure;
          });
        } else {
          const immediateFailure = waitForLiveError('Connection unavailable on attempt 3');
          await act(async () => {
            window.dispatchEvent(new Event('online'));
            await immediateFailure;
          });
        }
        expect(fixture.connectionCount).toBe(3);
        expect(runtime.getSnapshot().records.map(record => record.id)).toEqual(
          fixture.recoveryRows.map(record => record.id));

        // The browser signal resets backoff for one prompt attempt. A failed
        // attempt then resumes the existing exponential retry sequence.
        await act(async () => { await vi.advanceTimersByTimeAsync(249); });
        expect(fixture.connectionCount).toBe(3);
        const fourthFailure = waitForLiveError('Connection unavailable on attempt 4');
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
          await fourthFailure;
        });
        expect(fixture.connectionCount).toBe(4);

        await act(async () => { await vi.advanceTimersByTimeAsync(499); });
        expect(fixture.connectionCount).toBe(4);
        const fifthFailure = waitForLiveError('Connection unavailable on attempt 5');
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
          await fifthFailure;
        });
        expect(fixture.connectionCount).toBe(5);
        expect(runtime.getSnapshot().records.map(record => record.id)).toEqual(
          fixture.recoveryRows.map(record => record.id));
      } finally {
        runtime.dispose();
        if (original) Object.defineProperty(document, 'visibilityState', original);
        else Reflect.deleteProperty(document, 'visibilityState');
      }
    },
  );

  it('bounds scroll measurements to the viewport neighborhood in a long history and preserves position when older rows arrive', () => {
    function History({ ids }: { ids: number[] }) {
      // Keep the real rows mounted, but model their uniform heights directly.
      // Re-scanning the full history for each mock scrollHeight read makes this
      // test measure runner speed instead of viewport-neighborhood work.
      scrollHeightRowCountOverride = ids.length;
      const reading = useReadingPosition(true, ids);
      return <div ref={reading.viewport} className="tb-chat-viewport" onScroll={reading.onScroll}
        onWheel={event => { if (event.deltaY !== 0) reading.noteUserScroll(); }}>
        <div ref={reading.content}>{ids.map((id, index) =>
          <article ref={element => reading.registerRow(String(id), element)} key={id} data-record-key={id} data-scroll-key={id} data-test-position={index}>{id}</article>)}</div>
      </div>;
    }
    const ids = Array.from({ length: 2000 }, (_, i) => i);
    const view = render(<History ids={ids} />);
    const box = document.querySelector<HTMLElement>('.tb-chat-viewport')!;
    const measure = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    const query = vi.spyOn(box, 'querySelectorAll');
    measure.mockClear();
    for (let i = 0; i < 30; i++) {
      fireEvent.wheel(box, { deltaY: 30 });
      box.scrollTop = 90000 + i * 30;
      fireEvent.scroll(box);
      fireEvent(box, new Event('scrollend'));
    }
    expect(measure.mock.calls.length).toBeLessThan(30 * 25);
    expect(query).not.toHaveBeenCalled();
    const anchor = box.querySelector<HTMLElement>('[data-record-key="988"]')!;
    const offset = anchor.getBoundingClientRect().top;
    view.rerender(<History ids={[-2, -1, ...ids]} />);
    expect(anchor.getBoundingClientRect().top).toBe(offset);
  });

  it('applies an older-page layout shift to the reader current scroll position', () => {
    function History({ ids }: { ids: number[] }) {
      const reading = useReadingPosition(true, ids);
      return <div ref={reading.viewport} className="tb-chat-viewport" onScroll={reading.onScroll}
        onWheel={event => { if (event.deltaY !== 0) reading.noteUserScroll(); }}>
        <div ref={reading.content}>{ids.map((id, index) =>
          <article ref={element => reading.registerRow(String(id), element)} key={id} data-record-key={id}
            data-scroll-key={id} data-test-position={index}>{id}</article>)}</div>
      </div>;
    }
    const ids = Array.from({ length: 2000 }, (_, i) => i);
    const view = render(<History ids={ids} />);
    const box = document.querySelector<HTMLElement>('.tb-chat-viewport')!;
    readAt(box, 900);
    const anchor = box.querySelector<HTMLElement>('[data-record-key="10"]')!;
    const previousTop = box.scrollTop;

    // Native scrolling can update scrollTop before its scroll handler runs.
    box.scrollTop = previousTop + 60;
    const readerPosition = anchor.getBoundingClientRect().top;
    view.rerender(<History ids={[-2, -1, ...ids]} />);

    expect(anchor.getBoundingClientRect().top).toBe(readerPosition);
    expect(box.scrollTop).toBe(previousTop + 60 + 2 * 92);
  });

  it.each(['above', 'below', 'latest', 'explicit expansion', 'settled request'] as const)(
    'preserves interleaved history layout: %s', direction => {
    extraBottomSpace = 2000;
    let reading: ReturnType<typeof useReadingPosition> | undefined;
    type Entry = { key: string; kind: string; height: number };
    const initial: Entry[] = [
      { key: 'prefix', kind: 'message', height: 400 },
      { key: 'upper-message', kind: 'message', height: 60 },
      { key: 'compaction-one', kind: 'divider', height: 28.448 },
      { key: 'compaction-two', kind: 'divider', height: 28.448 },
      { key: 'lower-message', kind: 'message', height: 60 },
      { key: 'tail', kind: 'message', height: 800 },
    ];
    const activity: Entry[] = [1, 2, 3].map(n => ({ key: `tool-run-${n}`, kind: 'activity', height: 24.021875 }));
    const divider: Entry = { key: 'new-divider', kind: 'divider', height: 28.448 };
    const outside: Entry[] = ['above', 'below'].map(side =>
      ({ key: `outside-${side}`, kind: 'activity', height: 324.021875 }));
    const gap = 12.8;
    const layout = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    const fallbackMeasure = layout.getMockImplementation();
    layout.mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testLayoutRow !== undefined) {
        if (this.style.display === 'none') return rect(0, 0);
        let cursor = 16;
        let count = 0;
        for (const child of this.parentElement!.children) {
          const row = child as HTMLElement;
          if (row.style.display === 'none') continue;
          if (count++) cursor += gap;
          const top = cursor + (Number.parseFloat(row.style.marginTop) || 0);
          const height = Number.parseFloat(row.dataset.testHeight ?? '0');
          if (row === this) return rect(top - scrollTop, height);
          cursor = top + height + (Number.parseFloat(row.style.marginBottom) || 0);
        }
      }
      return fallbackMeasure?.call(this) ?? rect(0, 50);
    });

    function History({ page }: { page: number }) {
      const entries = page === 0 ? initial
        : [outside[0], initial[0], initial[1], activity[0], initial[2], activity[1],
          ...(page === 2 ? [divider] : []), initial[3], activity[2], ...initial.slice(4), outside[1]];
      const position = useReadingPosition(true, entries.map(entry => entry.key));
      reading = position;
      return <div ref={position.viewport} className="tb-chat-viewport" onScroll={position.onScroll}
        onWheel={event => { if (event.deltaY !== 0) position.noteUserScroll(); }}>
        <div ref={position.content} style={{ display: 'flex', flexDirection: 'column', gap: '12.8px' }}>
          {entries.map(entry => <div key={entry.key}
            ref={element => position.registerRow(entry.key, element)} data-scroll-key={entry.key}
            className={entry.kind === 'divider' ? 'tb-chat-transition-marker' : undefined}
            data-test-layout-row="true" data-test-height={entry.height}
            data-activity-run={entry.kind === 'activity' ? entry.key : undefined}
            style={entry.kind === 'activity' ? { marginTop: '-3.2px', marginBottom: '-3.2px' } : undefined}>
            {entry.key}
          </div>)}
        </div>
      </div>;
    }

    const view = render(<History page={0} />);
    const box = document.querySelector<HTMLElement>('.tb-chat-viewport')!;
    readAt(box, 420);
    const row = (key: string) => box.querySelector<HTMLElement>(`[data-scroll-key="${key}"]`)!;
    const offset = (key: string) => row(key).getBoundingClientRect().top;
    const stableKeys = ['upper-message', 'compaction-one', 'compaction-two', 'lower-message', 'tail'];
    const before = new Map(stableKeys.map(key => [key, offset(key)]));
    // Three flex gaps and two dividers, rather than one absorbable margin.
    expect(offset('lower-message') - offset('upper-message') - 60).toBeCloseTo(95.296, 3);
    if (direction === 'explicit expansion') {
      reading!.holdPosition()();
      reading!.preserveVisiblePosition();
      view.rerender(<History page={1} />);
      for (const entry of activity) expect(row(entry.key).style.display).toBe('');
      return;
    }
    for (const page of [1, 2]) {
      const release = reading!.holdPosition();
      if (direction === 'settled request') release();
      view.rerender(<History page={page} />);
      release();
      for (const key of stableKeys) expect(offset(key)).toBeCloseTo(before.get(key)!, 5);
      for (const entry of activity) expect(row(entry.key).style.display).toBe('none');
      for (const entry of outside) expect(row(entry.key).style.display).toBe('');
    }
    expect(row(divider.key).style.display).toBe('none');
    // A harmless commit/ref reattachment must not drop held content.
    view.rerender(<History page={2} />);
    expect(row(divider.key).style.display).toBe('none');
    if (direction === 'latest' || direction === 'settled request') {
      act(() => reading!.scrollToLatest());
    } else {
      // Above: keep the lower bubble partially visible; below: only prefix is visible.
      fireEvent.wheel(box, { deltaY: direction === 'above' ? 300 : -300 });
      box.scrollTop = direction === 'above' ? 940 : 400;
      const anchorKey = direction === 'above' ? 'lower-message' : 'prefix';
      const anchorTop = offset(anchorKey);
      fireEvent.scroll(box);
      expect(offset(anchorKey)).toBeCloseTo(anchorTop, 5);
    }
    for (const entry of [...activity, divider]) expect(row(entry.key).style.display).toBe('');
    const ordered = [...box.querySelectorAll<HTMLElement>('[data-scroll-key]')];
    expect(ordered.map(element => element.textContent)).toEqual([
      'outside-above', 'prefix', 'upper-message', 'tool-run-1', 'compaction-one', 'tool-run-2',
      'new-divider', 'compaction-two', 'tool-run-3', 'lower-message', 'tail', 'outside-below',
    ]);
    for (let i = 1; i < ordered.length; i++) {
      expect(ordered[i].getBoundingClientRect().top).toBeGreaterThanOrEqual(ordered[i - 1].getBoundingClientRect().bottom);
    }
  });

  it('does not treat browser clamping after rows shrink as reader movement', () => {
    const { runtime, box } = setup();
    readAt(box, 1400);
    fireEvent(box, new Event('scrollend'));
    const previousTop = box.scrollTop;
    const anchor = screen.getByText('Message 15').closest<HTMLElement>('[data-scroll-key]')!;
    const viewportTop = box.getBoundingClientRect().top;
    const anchorOffset = anchor.getBoundingClientRect().top - viewportTop;

    // Removing rows above the reader reduces the maximum scroll position.
    // Model the browser clamp before React's layout effect can restore the row.
    clampScrollTopOnRead = true;
    act(() => runtime.publish({ records: runtime.state.records.filter((_, index) => index >= 5) }));
    clampScrollTopOnRead = false;

    expect(anchor.getBoundingClientRect().top - viewportTop).toBe(anchorOffset);
    expect(box.scrollTop).toBe(previousTop - 5 * 92);
  });

  it.each([40, 2000])('bounds anchor work across message, status and send updates with %i loaded rows', count => {
    const renderMessage = vi.fn((record: ConversationRecord) => record.kind === 'message' ? record.content : undefined);
    const measure = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    measure.mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('tb-chat-viewport')) return rect(0, 300);
      const id = this.dataset.scrollKey;
      if (id?.startsWith('message-')) return rect(16 + Number(id.slice(8)) * 92 - scrollTop, 80);
      return rect(-scrollTop, 0);
    });
    const { runtime, box } = setup(Array.from({ length: count }, (_, i) => message(i)), renderMessage);
    readAt(box, 1000);
    const anchor = screen.getByText('Message 11').closest('article')!;
    const offset = anchor.getBoundingClientRect().top;
    const query = vi.spyOn(box, 'querySelectorAll');
    for (let i = 0; i < 4; i++) {
      for (const { patch, expectedRenderedRows } of [
        { patch: { status: i % 2 ? 'ready' as const : 'stale' as const },
          expectedRenderedRows: [] },
        { patch: { sends: [] }, expectedRenderedRows: [] },
        { patch: { records: [...runtime.state.records, message(count + i)] },
          expectedRenderedRows: [`message-${count + i}`] },
      ]) {
        const rendersBeforeUpdate = renderMessage.mock.calls.length;
        measure.mockClear();
        act(() => runtime.publish(patch));
        // Binary search plus visible rows, not one measurement per loaded row.
        expect(measure.mock.calls.length).toBeLessThan(35);
        expect(query).not.toHaveBeenCalled();
        expect(anchor.getBoundingClientRect().top).toBe(offset);
        expect(renderMessage.mock.calls.slice(rendersBeforeUpdate).map(([record]) => record.id))
          .toEqual(expectedRenderedRows);
      }
    }
  });

  it('keeps the same visible row while content arrives below and exposes a latest-messages control', () => {
    const { runtime, box, input } = setup();
    readAt(box, 600);
    const anchor = screen.getByText('Message 7').closest('article')!;
    const offset = anchor.getBoundingClientRect().top;
    input.focus();
    fireEvent.change(input, { target: { value: 'Draft stays here' } });
    input.setSelectionRange(5, 5);
    act(() => runtime.publish({ records: [...initialRows, message(20)] }));
    expect(box.scrollTop).toBe(600);
    expect(anchor.getBoundingClientRect().top).toBe(offset);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeTruthy();
    expect(input.value).toBe('Draft stays here');
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(5);
  });

  it('counts unseen bubbles, reveals the next one with minimal scroll, then scrolls to the bottom', () => {
    extraBottomSpace = 132;
    const { runtime, box } = setup();
    readAt(box, 500);
    const sentFromAnotherClient = { ...message(20), deviceId: 'another-browser', clientMessageId: 'own-send-elsewhere' };
    act(() => runtime.publish({ records: [...initialRows, sentFromAnotherClient, receivedMessage(21), receivedMessage(22)] }));

    const revealButton = screen.getByRole('button', { name: '2 unseen messages' });
    expect(revealButton.textContent).toBe('');
    expect(revealButton.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    revealButton.focus();
    const firstBubble = box.querySelector<HTMLElement>('[data-scroll-key="message-21"]')!;
    const revealTop = box.scrollTop + firstBubble.getBoundingClientRect().bottom - revealButton.getBoundingClientRect().top;
    fireEvent.click(revealButton);

    expect(scrollTo).toHaveBeenLastCalledWith({ top: revealTop, behavior: 'smooth' });
    const bottomButton = screen.getByRole('button', { name: 'Scroll to bottom' });
    expect(bottomButton.textContent).toBe('');
    expect(bottomButton.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    expect(bottomButton).toBe(revealButton);
    expect(document.activeElement).toBe(revealButton);

    box.scrollTop = revealTop;
    fireEvent.scroll(box);
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();

    scrollTo.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Scroll to bottom' }));
    for (let frame = 0; frame < 4 && scrollTo.mock.calls.length === 0; frame++) {
      advanceNextFrame(performance.now() + 16 * (frame + 1));
    }
    expect(scrollTo).toHaveBeenLastCalledWith({ top: box.scrollHeight - box.clientHeight, behavior: 'smooth' });
    expect(document.activeElement).toBe(box);
    box.scrollTop = box.scrollHeight - box.clientHeight;
    fireEvent.scroll(box);
    expect(screen.queryByRole('button', { name: latestButtonName })).toBeNull();
  });

  it.each([false, true])('reveals a short unseen bubble above the floating control when composer hidden=%s', composerHidden => {
    extraBottomSpace = composerHidden ? 96 : 132;
    const { runtime, box } = setup();
    if (composerHidden) box.parentElement!.classList.add('tb-chat-host-composer-hidden');
    readAt(box, 500);
    act(() => runtime.publish({ records: [...initialRows, receivedMessage(20), receivedMessage(21)] }));

    const revealButton = screen.getByRole('button', { name: '2 unseen messages' });
    const visibleBottom = revealButton.getBoundingClientRect().top;
    const firstBubble = box.querySelector<HTMLElement>('[data-scroll-key="message-20"]')!;
    expect(firstBubble.getBoundingClientRect().height).toBeLessThan(box.clientHeight);
    const revealTop = box.scrollTop + firstBubble.getBoundingClientRect().bottom - visibleBottom;
    expect(revealTop).toBeLessThan(box.scrollHeight - box.clientHeight);

    fireEvent.click(revealButton);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: revealTop, behavior: 'smooth' });
    box.scrollTop = revealTop;
    fireEvent.scroll(box);

    expect(firstBubble.getBoundingClientRect().bottom).toBeCloseTo(visibleBottom);
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
  });

  it('keeps an obscured bubble unseen until one pixel enters the unobscured area', () => {
    const { runtime, box } = setup();
    readAt(box, 500);
    act(() => runtime.publish({ records: [...initialRows, receivedMessage(20), receivedMessage(21)] }));
    const button = screen.getByRole('button', { name: '2 unseen messages' });
    const firstBubble = box.querySelector<HTMLElement>('[data-scroll-key="message-20"]')!;
    const visibleBottom = button.getBoundingClientRect().top;

    fireEvent.wheel(box, { deltaY: 1000 });
    box.scrollTop += firstBubble.getBoundingClientRect().top - (visibleBottom + 1);
    fireEvent.scroll(box);
    expect(screen.getByRole('button', { name: '2 unseen messages' })).toBe(button);

    box.scrollTop += 2;
    fireEvent.scroll(box);
    expect(screen.getByRole('button', { name: '1 unseen message' })).toBeTruthy();
  });

  it('shows Scroll to bottom above the bottom when no unseen bubbles remain', () => {
    const { box } = setup();
    readAt(box, 600);

    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
  });

  it('uses a consistent one-pixel tolerance at the bottom', () => {
    const { box } = setup();
    const bottom = box.scrollHeight - box.clientHeight;
    readAt(box, bottom - 2);
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();

    box.scrollTop = bottom - .75;
    fireEvent.scroll(box);
    expect(screen.queryByRole('button', { name: latestButtonName })).toBeNull();

    readAt(box, bottom - 1.25);
    const button = screen.getByRole('button', { name: 'Scroll to bottom' });
    scrollTo.mockClear();
    fireEvent.click(button);
    for (let frame = 0; frame < 4 && scrollTo.mock.calls.length === 0; frame++) {
      advanceNextFrame(performance.now() + 16 * (frame + 1));
    }
    expect(scrollTo).toHaveBeenLastCalledWith({ top: bottom, behavior: 'smooth' });
  });

  it('resolves the plain bottom-control destination after hiding its extra tail space', () => {
    const { box } = setup();
    extraBottomSpace = 24;
    const buttonVisibleBottom = box.scrollHeight - box.clientHeight;
    readAt(box, buttonVisibleBottom - 120);
    const button = screen.getByRole('button', { name: 'Scroll to bottom' });
    button.focus();
    scrollTo.mockClear();

    fireEvent.click(button);

    expect(screen.queryByRole('button', { name: latestButtonName })).toBeNull();
    expect(document.activeElement).toBe(box);
    expect(scrollTo).not.toHaveBeenCalled();

    extraBottomSpace = 0;
    const settledBottom = box.scrollHeight - box.clientHeight;
    for (let frame = 0; frame < 4 && scrollTo.mock.calls.length === 0; frame++) {
      advanceNextFrame(performance.now() + 16 * (frame + 1));
    }
    expect(scrollTo).toHaveBeenLastCalledWith({ top: settledBottom, behavior: 'smooth' });
    expect(screen.queryByRole('button', { name: latestButtonName })).toBeNull();
  });

  it('does not count activity folds as unseen message bubbles', () => {
    const { runtime, box } = setup();
    readAt(box, 500);
    const activeOwnerTurn = createTurnProvenance({
      seq: 20, sessionKey: 'reading', messageId: initialRows.at(-1)!.id, origin: 'user:person',
      status: 'running', triggerSource: 'human', raw: { seq: 20, origin: 'user:person' },
    }, [initialRows.at(-1)!], 'person', 'person');
    const activityRows = [
      { ...message(20), id: 'activity-1', sender: 'process:events', messageType: 'substrate', content: 'Quiet for 3 h' },
      { ...message(21), id: 'activity-2', sender: 'process:events', messageType: 'substrate', content: 'Quiet for 4 h' },
    ];
    act(() => runtime.publish({ activityTurnStateAvailable: true, activeTurn: activeOwnerTurn,
      records: [...initialRows, ...activityRows] }));

    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
  });

  it.each([false, true])('top-aligns a bubble taller than the unobscured area with composer hidden=%s', composerHidden => {
    const { runtime, box } = setup();
    if (composerHidden) box.parentElement!.classList.add('tb-chat-host-composer-hidden');
    readAt(box, 500);
    act(() => runtime.publish({ records: [...initialRows, receivedMessage(20), receivedMessage(21), receivedMessage(22), receivedMessage(23)] }));
    const tallBubble = box.querySelector<HTMLElement>('[data-scroll-key="message-20"]')!;
    const startTop = box.scrollTop;
    const viewportBounds = box.getBoundingClientRect();
    const visibleBottom = screen.getByRole('button', { name: '4 unseen messages' }).getBoundingClientRect().top;
    const visibleHeight = visibleBottom - viewportBounds.top;
    const offscreenTop = visibleBottom + 50;
    Object.defineProperty(tallBubble, 'getBoundingClientRect', { configurable: true,
      value: () => rect(offscreenTop - (box.scrollTop - startTop), 260) });
    expect(260).toBeLessThan(box.clientHeight);
    expect(260).toBeGreaterThan(visibleHeight);
    expect(tallBubble.getBoundingClientRect().top).toBeGreaterThan(visibleBottom);
    reducedMotion = true;
    const expectedTop = startTop + offscreenTop - viewportBounds.top;

    fireEvent.click(screen.getByRole('button', { name: '4 unseen messages' }));

    expect(scrollTo).toHaveBeenLastCalledWith({ top: expectedTop, behavior: 'instant' });
    expect(box.scrollTop).toBe(expectedTop);
    expect(tallBubble.getBoundingClientRect().top).toBe(box.getBoundingClientRect().top);
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
  });

  it.each([0, 40])('keeps the latest content in the same frame when previously %i pixels from bottom', gap => {
    const { runtime, box } = setup();
    readAt(box, box.scrollHeight - box.clientHeight - gap);
    const startingBottom = box.scrollHeight - box.clientHeight;
    scrollTo.mockClear();
    act(() => runtime.publish({ records: [...initialRows, message(20), message(21)] }));
    expect(animate).toHaveBeenCalledTimes(2);
    expect(box.scrollTop).toBe(startingBottom - gap);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(animationFrames.size).toBe(1);
    act(() => runtime.publish({ records: [...runtime.state.records, message(22)] }));
    expect(animate).toHaveBeenCalledTimes(3);
    expect(animationFrames.size).toBe(1);
    advanceNextFrame(performance.now() + 300);
    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
  });

  it('keeps the newest bubble still while the active-activity caption appears and clears', () => {
    modelActiveCaptionSlot = true;
    const { runtime, box } = setup();
    const newest = rows().at(-1)!;
    const originalTop = newest.getBoundingClientRect().top;
    const activeTurn = createTurnProvenance({
      seq: 21, sessionKey: 'reading', messageId: 'activity-trigger', origin: 'agent:other',
      status: 'running', triggerSource: 'agent', raw: { seq: 21, origin: 'agent:other' },
    }, [], 'person', 'person');

    act(() => runtime.publish({ provenanceAvailable: true, activityTurnStateAvailable: true, activeTurn }));
    expect(screen.getByRole('status', { name: 'Active turn: Other activity' })).toBeTruthy();
    expect(newest.getBoundingClientRect().top).toBe(originalTop);

    act(() => runtime.publish({ activeTurn: undefined }));
    expect(screen.queryByRole('status', { name: 'Active turn: Other activity' })).toBeNull();
    expect(newest.getBoundingClientRect().top).toBe(originalTop);
    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
  });

  it('lets the reader interrupt following, reveal an unseen bubble, then return to the bottom', () => {
    extraBottomSpace = 132;
    const { runtime, box } = setup();
    act(() => runtime.publish({ records: [...initialRows, message(20)] }));
    readAt(box, 500);
    scrollTo.mockClear();
    act(() => runtime.publish({ records: [...runtime.state.records, receivedMessage(21)] }));
    expect(box.scrollTop).toBe(500);
    expect(scrollTo).not.toHaveBeenCalled();
    const button = screen.getByRole('button', { name: /\d+ unseen messages?/ });
    button.focus();
    const nextBubble = box.querySelector<HTMLElement>('[data-scroll-key="message-21"]')!;
    const revealTop = box.scrollTop + nextBubble.getBoundingClientRect().bottom - button.getBoundingClientRect().top;
    fireEvent.click(button);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: revealTop, behavior: 'smooth' });
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
    expect(document.activeElement).toBe(button);

    box.scrollTop = revealTop;
    fireEvent.scroll(box);
    scrollTo.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Scroll to bottom' }));
    for (let frame = 0; frame < 4 && scrollTo.mock.calls.length === 0; frame++) {
      advanceNextFrame(performance.now() + 16 * (frame + 1));
    }
    expect(scrollTo).toHaveBeenLastCalledWith({ top: box.scrollHeight - box.clientHeight, behavior: 'smooth' });
    expect(document.activeElement).toBe(box);
    box.scrollTop = box.scrollHeight;
    fireEvent.scroll(box);
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
  });

  it('keeps the latest message above the composer when the viewport shrinks after Latest messages', () => {
    const { box } = setup();
    readAt(box, 0);
    const button = screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ });
    fireEvent.click(button);
    for (let frame = 0; frame < 4 && scrollTo.mock.calls.length === 0; frame++) {
      advanceNextFrame(performance.now() + 16 * (frame + 1));
    }
    const oldBottom = box.scrollHeight - box.clientHeight;

    // The smooth scroll reaches its old target as the iOS keyboard resizes the viewport.
    box.scrollTop = oldBottom;
    viewportHeight = 220;
    fireEvent.scroll(box);

    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
  });

  it('keeps following after a hand-scroll to the bottom when the viewport shrinks', () => {
    const { box } = setup();
    readAt(box, box.scrollHeight - box.clientHeight);
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();

    viewportHeight = 220;
    fireEvent.scroll(box);

    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
  });

  it('keeps following through a viewport resize observed before scroll events', () => {
    const { box } = setup();
    readAt(box, 0);
    fireEvent.click(screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ }));
    box.scrollTop = box.scrollHeight - box.clientHeight;
    fireEvent.scroll(box);

    viewportHeight = 220;
    notifyResizeObservers();

    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: box.scrollHeight - box.clientHeight, behavior: 'instant' });
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
  });

  it('tracks the visible viewport through keyboard motion while following the latest message', () => {
    const visualViewport = installVisualViewport(300);
    const { box } = setup();
    expect(styleSource).toContain('max-height: calc(100% - var(--tb-chat-keyboard-inset, 0px));');
    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);

    for (const height of [270, 240, 210, 180]) {
      act(() => visualViewport.resizeTo(height));
      notifyResizeObservers();

      expect(box.clientHeight).toBe(height);
      expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
      expect(scrollTo).toHaveBeenLastCalledWith({ top: box.scrollHeight - box.clientHeight, behavior: 'instant' });
      expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
    }

    act(() => visualViewport.resizeTo(300));
    notifyResizeObservers();
    expect(box.clientHeight).toBe(300);
    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
  });

  it('keeps the latest message aligned in the frame that applies a keyboard inset', () => {
    viewportHeight = 874;
    const visualViewport = installVisualViewport(874);
    const { box } = setup();
    const oldBottom = box.scrollHeight - box.clientHeight;

    act(() => visualViewport.resizeTo(529));

    const newBottom = box.scrollHeight - box.clientHeight;
    expect(box.clientHeight).toBe(529);
    expect(newBottom - oldBottom).toBe(345);
    expect(box.scrollTop).toBe(newBottom);
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
  });

  it('drops the bottom safe-area clearance while a software keyboard occupies the visual viewport', () => {
    viewportHeight = 874;
    const visualViewport = installVisualViewport(874);
    const { box } = setup();
    const chat = box.closest<HTMLElement>('.tb-chat')!;
    expect(chat.classList.contains('tb-chat-keyboard-open')).toBe(false);
    expect(screen.getByRole('button', { name: 'Send message' })).toBeTruthy();

    act(() => visualViewport.resizeTo(529));
    expect(chat.classList.contains('tb-chat-keyboard-open')).toBe(true);
    expect(keyboardInset()).toBe(345);
    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    expect(screen.getByRole('button', { name: 'Send message' })).toBeTruthy();

    act(() => visualViewport.resizeTo(874));
    expect(chat.classList.contains('tb-chat-keyboard-open')).toBe(false);
    expect(keyboardInset()).toBe(0);
    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
  });

  it('keeps the keyboard clearance state through incremental opening and closing', () => {
    viewportHeight = 874;
    vi.stubGlobal('innerHeight', 874);
    const visualViewport = installVisualViewport(874);
    const { box } = setup();
    const chat = box.closest<HTMLElement>('.tb-chat')!;

    for (const height of [800, 720, 640, 560, 529]) {
      act(() => visualViewport.resizeTo(height));
      expect(chat.classList.contains('tb-chat-keyboard-open')).toBe(height < 754);
      expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    }

    for (const height of [620, 710, 800, 874]) {
      act(() => visualViewport.resizeTo(height));
      expect(chat.classList.contains('tb-chat-keyboard-open')).toBe(height < 754);
      expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    }
  });

  it('retains safe-area clearance for a desktop viewport resize', () => {
    viewportHeight = 874;
    const visualViewport = installVisualViewport(874);
    const { box } = setup();
    const chat = box.closest<HTMLElement>('.tb-chat')!;
    vi.stubGlobal('innerHeight', 529);

    act(() => visualViewport.resizeTo(529));
    expect(chat.classList.contains('tb-chat-keyboard-open')).toBe(false);
  });

  it('keeps the latest message aligned in the frame the Chat container resizes', () => {
    viewportHeight = 874;
    installVisualViewport(874);
    const { box } = setup();
    const root = box.closest<HTMLElement>('.tb-chat')!;
    const oldBottom = box.scrollHeight - box.clientHeight;

    // Model the host reducing the available view by 345 px, before the
    // transcript's own ResizeObserver is delivered.
    viewportHeight = 529;
    notifyResizeObserver(root);

    const newBottom = box.scrollHeight - box.clientHeight;
    expect(box.clientHeight).toBe(529);
    expect(newBottom - oldBottom).toBe(345);
    expect(box.scrollTop).toBe(newBottom);
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
  });

  it('preserves an away reader in the frame the Chat container resizes', () => {
    viewportHeight = 874;
    installVisualViewport(874);
    const { box } = setup();
    const root = box.closest<HTMLElement>('.tb-chat')!;
    readAt(box, 700);
    const anchor = screen.getByText('Message 8').closest('article')!;
    const scrollTopBefore = box.scrollTop;
    const anchorTopBefore = anchor.getBoundingClientRect().top;

    viewportHeight = 529;
    notifyResizeObserver(root);

    expect(box.scrollTop).toBe(scrollTopBefore);
    expect(anchor.getBoundingClientRect().top).toBe(anchorTopBefore);
    expect(screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeTruthy();
  });

  it('keeps an away reader anchored while the keyboard moves the visible viewport', () => {
    const visualViewport = installVisualViewport(300);
    const { box } = setup();
    readAt(box, 700);
    const anchor = screen.getByText('Message 8').closest('article')!;
    const before = anchor.getBoundingClientRect().top;

    for (const height of [260, 220, 180]) {
      act(() => visualViewport.resizeTo(height));
      expect(anchor.getBoundingClientRect().top).toBe(before);
      notifyResizeObservers();

      expect(box.clientHeight).toBe(height);
      expect(anchor.getBoundingClientRect().top).toBe(before);
      expect(screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeTruthy();
    }
  });

  it('keeps following through a delayed inset scroll adjustment without reader input', async () => {
    viewportHeight = 874;
    vi.useFakeTimers();
    const { box } = setup();
    const oldBottom = box.scrollHeight - box.clientHeight;
    fireEvent.scroll(box);
    expect(box.scrollTop).toBe(oldBottom);

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });

    // A late host inset reduces the viewport by 479 px. Chat sees the resize
    // and moves to the new bottom, then WebKit restores the prior scroll offset.
    viewportHeight = 395;
    notifyResizeObservers();
    const insetBottom = box.scrollHeight - box.clientHeight;
    expect(box.scrollTop).toBe(insetBottom);
    box.scrollTop = oldBottom;
    fireEvent.scroll(box);

    expect(box.scrollTop).toBe(insetBottom);
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
  });

  it('keeps a short touch flick away from latest through post-lift momentum', () => {
    const { box } = setup();
    const bottom = box.scrollHeight - box.clientHeight;

    fireEvent.touchStart(box);
    fireEvent.touchMove(box);
    box.scrollTop = bottom - 40;
    fireEvent.scroll(box);
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();

    fireEvent.touchEnd(box);
    box.scrollTop = bottom - 160;
    fireEvent.scroll(box);

    expect(box.scrollTop).toBe(bottom - 160);
    expect(screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeTruthy();

    fireEvent(box, new Event('scrollend'));
  });

  it('preserves a reader scroll without a matching layout-restoration offset', () => {
    const { box } = setup();
    const bottom = box.scrollHeight - box.clientHeight;

    // Let the initial instant scroll settle, then model a browser, assistive
    // technology, find-in-page, or scrollbar move that has no input event.
    fireEvent.scroll(box);
    box.scrollTop = bottom - 180;
    fireEvent.scroll(box);

    expect(box.scrollTop).toBe(bottom - 180);
    expect(screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeTruthy();
  });

  it('preserves an away reader position when the viewport resizes', () => {
    const { box } = setup();
    readAt(box, 600);

    viewportHeight = 220;
    notifyResizeObservers();

    expect(box.scrollTop).toBe(600);
    expect(screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeTruthy();
  });

  it('opens and reloads a ready conversation at the newest message', () => {
    const first = setup();
    expect(first.box.scrollTop).toBe(first.box.scrollHeight - first.box.clientHeight);
    readAt(first.box, 600);
    expect(screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeTruthy();

    cleanup();
    const { box } = setup();

    expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
  });

  it('stays at the latest message when initial content grows before its scroll event arrives', () => {
    const runtime = new ReadingRuntime();
    runtime.state = { ...runtime.state, status: 'loading', records: [] };
    render(<TightbeamChat sessionKey="reading" adapter={{ open: () => runtime }} />);
    const box = screen.getByRole('log');

    scrollTo.mockClear();
    act(() => runtime.publish({ status: 'ready', records: initialRows }));
    const initialBottom = box.scrollHeight - box.clientHeight;
    expect(box.scrollTop).toBe(initialBottom);

    // A late layout change can land before the scroll event from the initial
    // instant scroll. That event must not be interpreted as a reader leaving the tail.
    lateLayoutGrowth = 1760;
    fireEvent.scroll(box);

    const settledBottom = box.scrollHeight - box.clientHeight;
    expect(scrollTo).toHaveBeenLastCalledWith({ top: settledBottom, behavior: 'instant' });
    expect(box.scrollTop).toBe(settledBottom);
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
  });

  it('keeps following through cold-launch history loading and later layout growth', async () => {
    const runtime = new ReadingRuntime();
    runtime.state = { ...runtime.state, records: [message(20)], hasOlder: true };
    runtime.loadOlder = async () => {
      runtime.publish({ loadingOlder: true });
      await Promise.resolve();
      runtime.publish({
        records: [...Array.from({ length: 12 }, (_, i) => message(i)), ...runtime.state.records],
        hasOlder: false,
        loadingOlder: false,
      });
    };
    render(<TightbeamChat sessionKey="reading" adapter={{ open: () => runtime }} />);
    const box = screen.getByRole('log');
    const bottom = () => Math.max(0, box.scrollHeight - box.clientHeight);
    scrollTo.mockImplementation(function (this: HTMLElement, options: ScrollToOptions) {
      this.scrollTop = options.top ?? 0;
    });

    expect(box.scrollTop).toBe(bottom());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    expect(box.scrollTop).toBe(bottom());

    lateLayoutGrowth = 960;
    notifyResizeObservers();

    expect(box.scrollTop).toBe(bottom());
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
  });

  it('keeps initial bottom-follow when an unsolicited scroll restoration races automatic history prefetch', async () => {
    const runtime = new ReadingRuntime();
    runtime.state = { ...runtime.state, records: Array.from({ length: 6 }, (_, i) => message(i + 20)), hasOlder: true };
    runtime.loadOlder = async () => {
      runtime.publish({ loadingOlder: true });
      await Promise.resolve();
      runtime.publish({
        records: [...Array.from({ length: 12 }, (_, i) => message(i)), ...runtime.state.records],
        hasOlder: false,
        loadingOlder: false,
      });
    };
    scrollTo.mockImplementation(function (this: HTMLElement, options: ScrollToOptions) {
      this.scrollTop = options.top ?? 0;
    });
    render(<TightbeamChat sessionKey="reading" adapter={{ open: () => runtime }} />);
    const box = screen.getByRole('log');
    const bottom = () => Math.max(0, box.scrollHeight - box.clientHeight);

    expect(box.scrollTop).toBe(bottom());
    scrollTo.mockClear();
    // WebKit may apply its initial scroll restoration without a reader gesture.
    // The automatic first history prefetch must not turn that into an away reading position.
    box.scrollTop = 0;
    fireEvent.scroll(box);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });

    expect(box.scrollTop).toBe(bottom());
    expect(scrollTo.mock.calls.length).toBeGreaterThan(0);
    expect(scrollTo.mock.calls.every(([options]) => options.behavior === 'instant')).toBe(true);
    expect(screen.queryByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeNull();
  });

  it('preserves an away reader anchor through older history loading and layout growth', async () => {
    const runtime = new ReadingRuntime();
    runtime.state = { ...runtime.state, records: initialRows, hasOlder: true };
    let releaseOlder!: () => void;
    const olderPage = new Promise<void>(resolve => { releaseOlder = resolve; });
    runtime.loadOlder = async () => {
      runtime.publish({ loadingOlder: true });
      await olderPage;
      runtime.publish({
        records: [...Array.from({ length: 12 }, (_, i) => message(i - 12)), ...runtime.state.records],
        hasOlder: false,
        loadingOlder: false,
      });
    };
    render(<TightbeamChat sessionKey="reading" adapter={{ open: () => runtime }} />);
    const box = screen.getByRole('log');
    const anchor = screen.getByText('Message 1').closest('article')!;
    readAt(box, 0);
    const anchorTop = anchor.getBoundingClientRect().top;

    await act(async () => { releaseOlder(); await olderPage; });

    expect(anchor.getBoundingClientRect().top).toBe(anchorTop);
    expect(screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeTruthy();
    lateLayoutGrowth = 960;
    notifyResizeObservers();
    expect(anchor.getBoundingClientRect().top).toBe(anchorTop);
    expect(screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ })).toBeTruthy();
  });

  it('does not apply a browser-adjusted scroll offset twice when older history arrives', async () => {
    const runtime = new ReadingRuntime();
    const currentPage = Array.from({ length: 20 }, (_, i) => message(i + 100));
    runtime.state = { ...runtime.state, records: currentPage, hasOlder: true };
    let releaseOlder!: () => void;
    const olderPage = new Promise<void>(resolve => { releaseOlder = resolve; });
    const followUpPage = deferred<void>();
    runtime.loadOlder = async () => {
      runtime.publish({ loadingOlder: true });
      await olderPage;
      runtime.publish({
        records: [...Array.from({ length: 12 }, (_, i) => message(i + 88)), ...runtime.state.records],
        hasOlder: false,
        loadingOlder: false,
      });
      await followUpPage.promise;
      runtime.publish({ recordEventsLoading: false });
    };
    render(<TightbeamChat sessionKey="reading" adapter={{ open: () => runtime }} />);
    const box = screen.getByRole('log');
    const anchor = screen.getByText('Message 101').closest('article')!;
    readAt(box, 0);
    const anchorTop = anchor.getBoundingClientRect().top;

    // Model a browser scroll adjustment that lands before Chat's layout correction.
    box.scrollTop = 145;
    await act(async () => { releaseOlder(); await olderPage; });

    expect(runtime.state.records).toHaveLength(32);
    expect(screen.getByText('Message 88')).toBeTruthy();
    expect(anchor.getBoundingClientRect().top).toBe(anchorTop);
    expect(box.scrollTop).toBe(12 * 92);
    expect(screen.queryByRole('alert')).toBeNull();

    // The record-event page can publish after the message page while loadOlder
    // is still pending; this second layout pass must use the newly captured base.
    act(() => runtime.publish({ recordEventsLoading: true }));
    expect(anchor.getBoundingClientRect().top).toBe(anchorTop);
    expect(box.scrollTop).toBe(12 * 92);

    await act(async () => { followUpPage.resolve(); await followUpPage.promise; });
  });

  it('refreshes the held offset when the reader moves during older history loading', async () => {
    const runtime = new ReadingRuntime();
    const currentPage = Array.from({ length: 20 }, (_, i) => message(i + 100));
    runtime.state = { ...runtime.state, records: currentPage, hasOlder: true };
    let releaseOlder!: () => void;
    const olderPage = new Promise<void>(resolve => { releaseOlder = resolve; });
    runtime.loadOlder = async () => {
      runtime.publish({ loadingOlder: true });
      await olderPage;
      runtime.publish({
        records: [...Array.from({ length: 12 }, (_, i) => message(i + 88)), ...runtime.state.records],
        hasOlder: false,
        loadingOlder: false,
      });
    };
    render(<TightbeamChat sessionKey="reading" adapter={{ open: () => runtime }} />);
    const box = screen.getByRole('log');
    const anchor = screen.getByText('Message 101').closest('article')!;
    readAt(box, 0);

    fireEvent.wheel(box, { deltaY: 100 });
    box.scrollTop = 40;
    fireEvent.scroll(box);
    const anchorTop = anchor.getBoundingClientRect().top;
    // Model the browser adjustment following the reader's move.
    box.scrollTop = 185;
    await act(async () => { releaseOlder(); await olderPage; });

    expect(anchor.getBoundingClientRect().top).toBe(anchorTop);
    expect(box.scrollTop).toBe(40 + 12 * 92);
  });

  it('returns to the newest message after submission, clears the composer at once, and leaves a rejected draft alone', () => {
    const { runtime, box, input } = setup();
    readAt(box, 600);
    fireEvent.change(input, { target: { value: 'Send from an earlier message' } });
    runtime.send = vi.fn(() => 'client-send');

    fireEvent.submit(input.closest('form')!);

    expect(scrollTo).toHaveBeenLastCalledWith({ top: box.scrollHeight - box.clientHeight, behavior: 'smooth' });
    expect(input.value).toBe('');
    act(() => runtime.publish({ sends: [{
      sessionKey: 'reading', deviceId: 'device', clientMessageId: 'client-send',
      content: 'Send from an earlier message', submittedAt: new Date().toISOString(),
      status: 'accepted', reconciled: false,
    }] }));
    expect(input.value).toBe('');

    readAt(box, 600);
    fireEvent.change(input, { target: { value: 'Keep when send is rejected' } });
    runtime.send = vi.fn(() => null);
    scrollTo.mockClear();

    fireEvent.submit(input.closest('form')!);

    expect(scrollTo).not.toHaveBeenCalled();
    expect(input.value).toBe('Keep when send is rejected');
  });

  it('preserves the reader across refresh notices and filtering that replaces row keys above them', () => {
    const { runtime, box, input } = setup();
    readAt(box, 950);
    const offset = screen.getByText('Message 11').closest('article')!.getBoundingClientRect().top;
    fireEvent.change(input, { target: { value: 'Unsent draft' } });
    act(() => runtime.publish({ status: 'stale' }));
    act(() => runtime.publish({ status: 'ready', records: initialRows.map((record, index) =>
      index < 5 ? { ...record, sender: 'agent:other', messageType: 'agent' } : record) }));
    expect(screen.getByText('Message 11').closest('article')!.getBoundingClientRect().top).toBe(offset);
    expect(input.value).toBe('Unsent draft');
    expect(runtime.state.records).toHaveLength(20);
  });

  it('preserves a surviving row when the original anchor disappears on an older-page refresh', () => {
    const { runtime, box } = setup();
    readAt(box, 20);
    const offset = screen.getByText('Message 1').closest('article')!.getBoundingClientRect().top;
    act(() => runtime.publish({ records: initialRows.slice(1) }));
    expect(screen.getByText('Message 1').closest('article')!.getBoundingClientRect().top).toBe(offset);
    expect(box.scrollTop).toBe(0);
  });

  it('uses instant placement without row animation for reduced-motion arrivals', () => {
    reducedMotion = true;
    const { runtime, box } = setup();
    act(() => runtime.publish({ records: [...initialRows, message(20)] }));
    expect(animate).not.toHaveBeenCalled();
    expect(scrollTo).toHaveBeenLastCalledWith({ top: box.scrollHeight - box.clientHeight, behavior: 'instant' });
    readAt(box, 600);
    fireEvent.click(screen.getByRole('button', { name: /^(?:\d+ unseen messages?|Scroll to bottom)$/ }));
    expect(scrollTo).toHaveBeenLastCalledWith({ top: box.scrollHeight - box.clientHeight, behavior: 'instant' });
  });

  it('tracks the nearest owner prompt above the visible transcript in both directions without moving the reader', () => {
    const { box } = setup();
    readAt(box, 0);
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();

    box.scrollTop = 600;
    const anchor = rows()[3];
    const originalOffset = anchor.getBoundingClientRect().top;
    fireEvent.scroll(box);
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 5');
    expect(targetForPreview()?.dataset.recordKey).toBe('message-5');
    expect(targetForPreview()!.getBoundingClientRect().bottom).toBeLessThanOrEqual(box.getBoundingClientRect().top);
    expect(box.scrollTop).toBe(600);
    expect(anchor.getBoundingClientRect().top).toBe(originalOffset);

    box.scrollTop = 950;
    fireEvent.scroll(box);
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 9');
    expect(targetForPreview()?.dataset.recordKey).toBe('message-9');

    box.scrollTop = 300;
    fireEvent.scroll(box);
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 2');
    expect(targetForPreview()?.dataset.recordKey).toBe('message-2');

    readAt(box, 0);
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();
  });

  it('keeps the floating prompt below the system inset and in-chat status on orientation changes', () => {
    const { runtime, box } = setup();
    readAt(box, 600);
    const chat = box.closest<HTMLElement>('.tb-chat')!;
    const anchor = rows()[3];
    const anchorTop = anchor.getBoundingClientRect().top;
    chat.style.setProperty('--tb-chat-safe-area-top', '42px');

    fireEvent(window, new Event('orientationchange'));
    expect(chat.style.getPropertyValue('--tb-chat-floating-prompt-top')).toBe('52px');

    act(() => runtime.publish({ loadingOlder: true }));
    expect(chat.querySelector('.tb-chat-runtime-notice')).not.toBeNull();
    expect(chat.style.getPropertyValue('--tb-chat-floating-prompt-top')).toBe('58px');
    expect(anchor.getBoundingClientRect().top).toBe(anchorTop);
    expect(box.scrollTop).toBe(600);
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 5');
  });

  it('updates the sticky prompt from registered rows without querying the transcript on scroll', () => {
    const { box } = setup();
    readAt(box, 0);
    const chat = box.closest<HTMLElement>('.tb-chat')!;
    const viewportQuery = vi.spyOn(box, 'querySelector');
    const chatQuery = vi.spyOn(chat, 'querySelector');

    box.scrollTop = box.scrollHeight - box.clientHeight;
    fireEvent.scroll(box);

    expect(viewportQuery).not.toHaveBeenCalled();
    expect(chatQuery).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 16');
  });

  it('waits for measurable bounds before showing the prompt miniature', () => {
    let layoutAvailable = false;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (!layoutAvailable) return rect(0, 0);
      if (this.classList.contains('tb-chat')) return rect(0, 50);
      if (this.classList.contains('tb-chat-viewport')) return rect(0, renderedViewportHeight());
      if (this.classList.contains('tb-chat-latest-user-prompt-measurement')) return rect(10, 60);
      const index = rows().indexOf(this);
      if (index >= 0) return rect(16 + index * 92 - scrollTop, 80);
      return rect(0, 50);
    });
    const sparseHistory = initialRows.map((record, index) => index === 0 || index === 6
      ? record : { ...record, role: 'assistant' as const, sender: 'assistant' });
    const { box } = setup(sparseHistory);

    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();

    layoutAvailable = true;
    readAt(box, 579);
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 6');
    expect(box.querySelector<HTMLElement>('[data-scroll-key="message-6"]')?.style.visibility).toBe('hidden');

    readAt(box, 650);
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 6');
    const target = targetForPreview()!;
    expect(target.getBoundingClientRect().bottom).toBeLessThanOrEqual(box.getBoundingClientRect().top);

    box.scrollTop = 1500;
    fireEvent.scroll(box);
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 6');
    expect(targetForPreview()?.dataset.recordKey).toBe('message-6');
  });

  it('pins a prompt at the bubble bottom edge and animates it back when it crosses down', () => {
    latestPromptOverlayHeight = 60;
    const { box } = setup();
    const chat = box.closest<HTMLElement>('.tb-chat')!;
    const crossingPrompt = box.querySelector<HTMLElement>('[data-scroll-key="message-6"]')!;
    const bubbleBottom = () => chat.querySelector<HTMLElement>('.tb-chat-latest-user-prompt-measurement')!
      .getBoundingClientRect().bottom;

    readAt(box, 577);
    expect(crossingPrompt.getBoundingClientRect().bottom).toBeGreaterThan(bubbleBottom());
    expect(crossingPrompt.getBoundingClientRect().top).toBeLessThan(bubbleBottom());
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();
    expect(crossingPrompt.style.visibility).not.toBe('hidden');

    box.scrollTop = 579;
    fireEvent.scroll(box);
    const preview = screen.getByRole('button', { name: 'Jump to user prompt' });
    expect(preview.textContent).toBe('Message 6');
    expect(targetForPreview()).toBe(crossingPrompt);
    expect(crossingPrompt.style.visibility).toBe('hidden');
    expect(screen.getAllByRole('button', { name: 'Jump to user prompt' })).toHaveLength(1);
    expect(animate).toHaveBeenCalledTimes(1);

    box.scrollTop = 577;
    fireEvent.scroll(box);
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 6');
    expect(crossingPrompt.style.visibility).toBe('hidden');
    expect(animate).toHaveBeenCalledTimes(2);
    expect(animate.mock.results[0].value.cancel).toHaveBeenCalledTimes(1);

    act(() => animate.mock.results[0].value.onfinish());
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 6');
    expect(crossingPrompt.style.visibility).toBe('hidden');

    const previewNode = chat.querySelector<HTMLElement>('.tb-chat-latest-user-prompt')!;
    const reverseAnimation = animate.mock.results[1].value;
    let cancelState: { overlayConnected: boolean; sourceVisibility: string } | undefined;
    reverseAnimation.cancel = vi.fn(() => {
      cancelState = { overlayConnected: previewNode.isConnected, sourceVisibility: crossingPrompt.style.visibility };
    });
    act(() => reverseAnimation.onfinish());
    expect(cancelState).toEqual({ overlayConnected: false, sourceVisibility: 'hidden' });
    expect(crossingPrompt.style.visibility).not.toBe('hidden');
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();

    box.scrollTop = 579;
    fireEvent.scroll(box);
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();
    expect(crossingPrompt.style.visibility).not.toBe('hidden');
    expect(animate).toHaveBeenCalledTimes(2);
  });

  it('slides a pinned prompt off when the next prompt reaches its bottom edge, then pins at that same edge', () => {
    const { box } = setup();
    latestPromptOverlayHeight = 100;
    const chat = box.closest<HTMLElement>('.tb-chat')!;
    const pinnedPrompt = box.querySelector<HTMLElement>('[data-scroll-key="message-5"]')!;
    const nextPrompt = box.querySelector<HTMLElement>('[data-scroll-key="message-6"]')!;
    const bubbleBottom = () => chat.querySelector<HTMLElement>('.tb-chat-latest-user-prompt-measurement')!
      .getBoundingClientRect().bottom;

    readAt(box, 450);
    let completed = 0;
    const finishMotions = () => {
      while (completed < animate.mock.results.length) {
        const motion = animate.mock.results[completed++].value;
        if (motion.onfinish) act(() => motion.onfinish());
      }
    };
    finishMotions();
    expect(bubbleBottom()).toBe(110);
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 5');
    expect(pinnedPrompt.style.visibility).toBe('hidden');
    expect(String((animate.mock.calls.at(-1)![0] as Keyframe[])[0].transform)).not.toContain('scale(');

    box.scrollTop = 458;
    fireEvent.scroll(box);
    expect(nextPrompt.getBoundingClientRect().top).toBe(bubbleBottom());
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 5');
    const beforeAdvance = animate.mock.calls.length;

    box.scrollTop = 459;
    fireEvent.scroll(box);
    expect(nextPrompt.getBoundingClientRect().top).toBeLessThan(bubbleBottom());
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 5');
    expect(animate).toHaveBeenCalledTimes(beforeAdvance + 1);
    const advanceFrames = animate.mock.calls[beforeAdvance][0] as Keyframe[];
    expect(String(advanceFrames[0].transform)).not.toContain('scale(');
    expect(Number.parseFloat(String(advanceFrames[1].transform).match(/translateY\((-?[\d.]+)px\)/)?.[1] ?? '0'))
      .toBeLessThan(0);
    expect(advanceFrames[0].width).toBe(advanceFrames[1].width);
    act(() => animate.mock.results[beforeAdvance].value.onfinish());
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();
    expect(pinnedPrompt.style.visibility).not.toBe('hidden');

    box.scrollTop = 537;
    fireEvent.scroll(box);
    expect(nextPrompt.getBoundingClientRect().bottom).toBeGreaterThan(bubbleBottom());
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();

    box.scrollTop = 538;
    fireEvent.scroll(box);
    expect(nextPrompt.getBoundingClientRect().bottom).toBe(bubbleBottom());
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 6');
    expect(nextPrompt.style.visibility).toBe('hidden');
    expect(animate).toHaveBeenCalledTimes(beforeAdvance + 2);
    const morphFrames = animate.mock.calls[beforeAdvance + 1][0] as Keyframe[];
    expect(String(morphFrames[0].transform)).not.toContain('scale(');
    expect(morphFrames[0].height).not.toBe(morphFrames[1].height);

    latestPromptOverlayHeight = 60;
    notifyResizeObserver(chat.querySelector('.tb-chat-latest-user-prompt-measurement')!);
    expect(bubbleBottom()).toBe(70);
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 6');
    expect(nextPrompt.style.visibility).toBe('hidden');
  });

  function pinSomePrompt(box: HTMLElement): HTMLElement {
    for (let position = 0; position <= 2000; position += 25) {
      readAt(box, position);
      const card = document.querySelector<HTMLElement>('.tb-chat-pinned-card[data-pinned]');
      if (card) return card;
    }
    throw new Error('No prompt pinned while scrolling.');
  }

  it('with scroll-pinned prompts, dismissing removes every card, leaves each original as it was and is remembered', () => {
    const { box } = setup(initialRows, undefined, true);
    const chat = box.closest<HTMLElement>('.tb-chat')!;
    const card = pinSomePrompt(box);
    const original = card.closest<HTMLElement>('article')!;
    expect(chat.querySelector('.tb-chat-latest-user-prompt')).toBeNull();
    // The original stays in the page; its row only carries how far it has eased into its summary.
    expect(original.hasAttribute('data-pinned-prompt')).toBe(true);
    expect(original.style.getPropertyValue('--tb-chat-pin-ease')).toBe('1');
    fireEvent.click(card.querySelector('.tb-chat-pinned-dismiss')!);
    expect(chat.querySelector('.tb-chat-pinned-rail')).toBeNull();
    expect(original.hasAttribute('data-pinned-prompt')).toBe(false);
    expect(original.style.getPropertyValue('--tb-chat-pin-ease')).toBe('');
    expect(window.localStorage.getItem('tb-chat:dismissed-prompt:reading')).toBe('true');
    readAt(box, 300);
    expect(chat.querySelector('.tb-chat-pinned-card')).toBeNull();
  });

  it('with scroll-pinned prompts, switching conversation leaves no pinned copy or hidden original behind', () => {
    const runtime = new ReadingRuntime();
    runtime.state = { ...runtime.state, records: initialRows };
    const adapter = { open: () => runtime };
    const view = render(<TightbeamChat sessionKey="reading" adapter={adapter} scrollPinnedPrompts />);
    const box = screen.getByRole('log');
    const card = pinSomePrompt(box);
    const original = card.closest<HTMLElement>('article')!;
    view.rerender(<TightbeamChat sessionKey="reading-other" adapter={adapter} scrollPinnedPrompts />);
    // The new conversation may pin one of its own prompts; nothing of the old one remains.
    const current = screen.getByRole('log');
    expect(card.isConnected).toBe(false);
    expect(original.querySelector('.tb-chat-pinned-rail')).toBeNull();
    expect([...document.querySelectorAll('.tb-chat-pinned-rail')].every(rail => current.contains(rail))).toBe(true);
  });

  function mockPromptClampLayout() {
    // Each line is 20px; collapsed prompts show ten.
    const linesOf = (element: HTMLElement) => (element.textContent ?? '').split('\n').length;
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('tb-chat-prompt-clamp-content')) return linesOf(this) * 20;
      return this.classList.contains('tb-chat-viewport') ? scrollHeight() : 40;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('tb-chat-prompt-clamp-content')) {
        const full = linesOf(this) * 20;
        return this.parentElement?.dataset.expanded ? full : Math.min(full, 200);
      }
      if (this.classList.contains('tb-chat-viewport')) return renderedViewportHeight();
      return this.classList.contains('tb-chat') && keyboardViewportSimulation ? viewportHeight : 300;
    });
  }
  const longText = Array.from({ length: 30 }, (_, index) => `Long line ${index + 1}`).join('\n');

  it.each([false, true])('with the long-prompt flag off, shows every prompt bubble exactly as before (pinned prompts=%s)', pinned => {
    mockPromptClampLayout();
    const rows = initialRows.map(row => row.id === 'message-3' ? { ...row, content: longText } : row);
    const { box } = setup(rows, undefined, pinned);
    expect(document.querySelector('.tb-chat-prompt-clamp, .tb-chat-prompt-clamp-content, .tb-chat-prompt-expand')).toBeNull();
    const body = box.querySelector<HTMLElement>('[data-scroll-key="message-3"] .tb-chat-bubble-body')!;
    expect(body.firstElementChild?.classList.contains('tb-chat-markdown')).toBe(true);
    expect(body.textContent).toContain('Long line 30');
  });

  it('shows the reader\'s own long prompts at ten lines with an expand button', () => {
    mockPromptClampLayout();
    const rows = initialRows.map(row => row.id === 'message-3' ? { ...row, content: longText }
      : row.id === 'message-4' ? { ...row, role: 'assistant' as const, sender: 'assistant', content: longText } : row);
    const { box } = setup(rows, undefined, false, true);
    const own = box.querySelector<HTMLElement>('[data-scroll-key="message-3"]')!;
    const agent = box.querySelector<HTMLElement>('[data-scroll-key="message-4"]')!;
    const short = box.querySelector<HTMLElement>('[data-scroll-key="message-2"]')!;
    expect(own.querySelector('button.tb-chat-prompt-expand')?.textContent).toBe('Show full message');
    expect(own.textContent).toContain('Long line 30');
    expect(agent.querySelector('.tb-chat-prompt-expand, .tb-chat-prompt-clamp')).toBeNull();
    expect(short.querySelector('.tb-chat-prompt-expand')).toBeNull();
    fireEvent.click(own.querySelector('button.tb-chat-prompt-expand')!, { clientX: 5000, clientY: 5000 });
    expect(own.querySelector('.tb-chat-prompt-expand')).toBeNull();
    expect(own.querySelector('.tb-chat-prompt-clamp')!.getAttribute('data-expanded')).toBe('true');
    // A live update re-renders the transcript; the prompt stays expanded.
    act(() => { notifyResizeObservers(); });
    expect(box.querySelector('[data-scroll-key="message-3"] .tb-chat-prompt-clamp')!.getAttribute('data-expanded')).toBe('true');
  });

  it.each([
    ['a code block', '```\nconst x = 1;\n```', '.tb-chat-code-scroll:only-child'],
    ['a small table', '| a | b |\n| - | - |\n| 1 | 2 |', '.tb-chat-table-scroll:only-child'],
  ])('keeps the reader\'s own prompt holding only %s frameless inside the ten-line clamp', (_name, content, inner) => {
    const rows = initialRows.map(row => row.id === 'message-3' ? { ...row, content } : row);
    const { box } = setup(rows, undefined, false, true);
    const own = box.querySelector<HTMLElement>('[data-scroll-key="message-3"]')!;
    const path = `.tb-chat-bubble-body > .tb-chat-prompt-clamp > .tb-chat-prompt-clamp-content > .tb-chat-markdown > ${inner}`;
    const css = readFileSync(resolve(import.meta.dirname, '../src/style.css'), 'utf8');
    expect(css).toContain(`.tb-chat-bubble:has(${path}`);
    let frameless: boolean;
    try {
      frameless = own.matches(`.tb-chat-bubble:has(${path})`);
    } catch {
      frameless = own.querySelector(path) !== null; // :has() not supported by this DOM
    }
    expect(frameless).toBe(true);
  });

  it('keeps the reading position when a prompt above the view expands', () => {
    mockPromptClampLayout();
    const rows = initialRows.map(row => row.id === 'message-3' ? { ...row, content: longText } : row);
    const { box } = setup(rows, undefined, false, true);
    readAt(box, 92 * 4 + 40);
    const anchor = box.querySelector<HTMLElement>('[data-scroll-key="message-6"]')!;
    const before = anchor.getBoundingClientRect().top;
    const own = box.querySelector<HTMLElement>('[data-scroll-key="message-3"]')!;
    expect(own.getBoundingClientRect().bottom).toBeLessThanOrEqual(box.getBoundingClientRect().top);
    // The prompt grows by 400px once it expands (after the position is captured).
    const grow = () => rowHeightOverrides.set('message-3', 480);
    document.addEventListener('click', grow);
    fireEvent.click(own.querySelector('button.tb-chat-prompt-expand')!, { clientX: 5000, clientY: 5000 });
    document.removeEventListener('click', grow);
    notifyResizeObservers();
    expect(anchor.getBoundingClientRect().top).toBeCloseTo(before, 0);
  });

  it('with scroll-pinned prompts on, leaves prompt rows and the pinned summary exactly as with the clamp off', () => {
    // #362: the ten-line clamp is off while prompts pin, so it changes neither the rows the
    // pinned cards sit in nor what a card shows. Ids made by useId differ between mounts.
    const sameIds = (html: string) => html.replace(/[:«]r[0-9a-z]+[:»]|_r_[0-9a-z]+_/g, ':id:');
    mockPromptClampLayout();
    const snapshot = (longPromptClamp: boolean) => {
      const rows = initialRows.map(row => ({ ...row, content: longText }));
      const { box } = setup(rows, undefined, true, longPromptClamp);
      const card = pinSomePrompt(box);
      const result = {
        rows: [...box.querySelectorAll<HTMLElement>('.tb-chat-bubble-human')].map(row => sameIds(row.outerHTML)),
        pinned: card.closest<HTMLElement>('article')?.dataset.scrollKey,
        summary: card.querySelector('.tb-chat-pinned-summary-text')!.textContent,
      };
      cleanup();
      return result;
    };
    const off = snapshot(false);
    const on = snapshot(true);
    expect(on).toEqual(off);
    expect(on.summary).toContain('Long line 30');
    expect(on.rows.join('')).not.toContain('tb-chat-prompt-clamp');
    expect(on.rows.join('')).not.toContain('Show full message');
  });

  it.each([false, true])('ends a person\'s message with one sender-and-time line (pinned prompts=%s)', pinned => {
    const { box } = setup(initialRows, undefined, pinned);
    const prompt = box.querySelector<HTMLElement>('[data-scroll-key="message-3"]')!;
    expect(prompt.querySelector('.tb-chat-pinned-source')!.lastElementChild?.className).toBe('tb-chat-bubble-meta');
    expect(prompt.querySelector(':scope > .tb-chat-bubble-sender')).toBeNull();
    if (pinned) {
      // A prompt with a card still ends its own content with that line; the card adds none.
      const card = pinSomePrompt(box);
      const own = [...card.closest('article')!.querySelector('.tb-chat-pinned-source')!.children];
      expect(own.at(-1)?.className).toBe('tb-chat-bubble-meta');
      expect(card.querySelector('.tb-chat-bubble-meta, .tb-chat-bubble-sender, .tb-chat-time')).toBeNull();
    }
  });

  it.each([false, true])('keeps the pin line when iOS moves the page for the keyboard (pinned prompts=%s)', pinned => {
    const { box } = setup(initialRows, undefined, pinned);
    const chat = box.closest<HTMLElement>('.tb-chat')!;
    const pinLine = () => chat.style.getPropertyValue('--tb-chat-floating-prompt-top');
    const before = pinLine();
    rootScreenShift = 396;
    act(() => { window.dispatchEvent(new Event('resize')); });
    // With scroll-pinned prompts the line comes from the page layout and stays; without, the
    // latest-prompt card keeps its existing behaviour.
    if (pinned) expect(pinLine()).toBe(before);
    else expect(pinLine()).not.toBe(before);
  });

  it('moves the prompt instantly with reduced motion enabled', () => {
    reducedMotion = true;
    latestPromptOverlayHeight = 60;
    const { box } = setup();
    const crossingPrompt = box.querySelector<HTMLElement>('[data-scroll-key="message-6"]')!;

    readAt(box, 579);
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 6');
    expect(crossingPrompt.style.visibility).toBe('hidden');
    expect(animate).not.toHaveBeenCalled();

    box.scrollTop = 577;
    fireEvent.scroll(box);
    expect(crossingPrompt.style.visibility).not.toBe('hidden');
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();
    expect(animate).not.toHaveBeenCalled();
  });

  it('hides the sticky copy when its represented original remains visible', () => {
    latestPromptOverlayHeight = 60;
    const answer = (id: number): CanonicalMessage => ({ ...message(id), role: 'assistant', sender: 'assistant' });
    const history = [message(1), message(2), ...Array.from({ length: 12 }, (_, index) => answer(index + 3))];
    const { box } = setup(history);
    readAt(box, 132);

    const preview = screen.getByRole('button', { name: 'Jump to user prompt' });
    const original = targetForPreview()!;
    expect(preview.textContent).toBe('Message 2');
    expect(original.getBoundingClientRect().bottom).toBeGreaterThan(box.getBoundingClientRect().top);
    expect(original.getBoundingClientRect().top).toBeLessThan(box.getBoundingClientRect().bottom);
    act(() => animate.mock.results[0].value.onfinish());
    box.scrollTop = 0;
    fireEvent.scroll(box);
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();
    expect(original.style.visibility).not.toBe('hidden');

    box.scrollTop = 120;
    fireEvent.scroll(box);
    expect(original.getBoundingClientRect().bottom).toBeGreaterThan(box.getBoundingClientRect().top);
    expect(original.style.visibility).not.toBe('hidden');
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();
  });

  it('persists a dismissed preview through reload and restores it only after a new submission', () => {
    const { runtime, box: initialBox } = setup();
    let box = initialBox;
    readAt(box, 600);
    expect(targetForPreview()?.dataset.recordKey).toBe('message-5');
    scrollTo.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss user prompt preview' }));

    expect(box.scrollTop).toBe(600);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(box.querySelector('[data-record-key="message-5"]')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();

    cleanup();
    render(<TightbeamChat sessionKey="reading" adapter={{ open: () => runtime }} />);
    box = screen.getByRole('log');
    readAt(box, 600);
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();

    act(() => runtime.publish({ agentDisplayName: 'Updated assistant' }));
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();
    box.scrollTop = 950;
    fireEvent.scroll(box);
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();
    readAt(box, 0);
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();

    act(() => runtime.publish({ records: [...runtime.state.records, message(20)] }));
    expect(box.querySelector('[data-record-key="message-20"]')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();

    const send = { sessionKey: 'reading', clientMessageId: 'c_new', deviceId: 'browser', content: 'Message 21',
      status: 'accepted' as const, submittedAt: '2026-10-23T00:00:00Z', reconciled: false };
    act(() => runtime.publish({ sends: [send] }));
    expect(screen.queryByRole('button', { name: 'Jump to user prompt' })).toBeNull();

    readAt(box, 600);
    let preview = screen.getByRole('button', { name: 'Jump to user prompt' });
    expect(preview.textContent).toBe('Message 5');
    expect(targetForPreview()?.dataset.recordKey).toBe('message-5');

    box.scrollTop = box.scrollHeight - box.clientHeight;
    fireEvent.scroll(box);
    preview = screen.getByRole('button', { name: 'Jump to user prompt' });
    expect(preview.textContent).toBe('Message 18');
    expect(targetForPreview()?.dataset.recordKey).toBe('message-18');
    expect(targetForPreview()!.getBoundingClientRect().bottom).toBeLessThanOrEqual(box.getBoundingClientRect().top);
    expect(box.querySelector('[data-record-key="local-c_new"]')?.getBoundingClientRect().top)
      .toBeGreaterThanOrEqual(box.getBoundingClientRect().top);
  });

  it('jumps to and focuses the exact older prompt represented by the sticky preview', () => {
    reducedMotion = true;
    const { box } = setup();
    readAt(box, 600);
    const button = screen.getByRole('button', { name: 'Jump to user prompt' });
    const targetId = button.getAttribute('aria-controls');
    const target = targetId ? document.getElementById(targetId) : null;
    expect(target?.dataset.recordKey).toBe('message-5');
    expect(target?.dataset.recordKey).not.toBe('message-19');
    expect(target?.getBoundingClientRect().bottom).toBeLessThanOrEqual(box.getBoundingClientRect().top);
    scrollTo.mockClear();

    fireEvent.click(button);

    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ behavior: 'instant' }));
    expect(document.activeElement).toBe(target);
    expect(target!.getBoundingClientRect().top).toBeGreaterThanOrEqual(box.getBoundingClientRect().top);
    expect(target!.getBoundingClientRect().bottom).toBeLessThanOrEqual(box.getBoundingClientRect().bottom);
    expect(screen.getByRole('button', { name: 'Jump to user prompt' }).textContent).toBe('Message 2');
    expect(targetForPreview()?.dataset.recordKey).toBe('message-2');

    reducedMotion = false;
    const previousPrompt = targetForPreview();
    scrollTo.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Jump to user prompt' }));
    expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ behavior: 'smooth' }));
    expect(document.activeElement).toBe(previousPrompt);
  });
});

it('reveals overlapping event pages with their conversation and preserves the away reading anchor', () => {
  const runtime = new ReadingRuntime();
  const timed = (id: number, role = 'user'): CanonicalMessage => ({ ...message(id), role,
    sender: role === 'user' ? 'user:person' : 'Fixture assistant', createdAt: new Date(id * 1000).toISOString() });
  const events = [10, ...Array.from({ length: 10 }, (_, i) => 85 + i), 110].map(at => ({
    eventId: `assignment.opened:fixture-${at}`, sessionKey: 'reading', at: at * 1000, kind: 'assignment.opened',
    record: { type: 'assignment', id: `fixture-${at}`, detail: `/api/assignments/fixture-${at}` },
    actorSessionKey: 'reading', tiedAs: ['opener'], cause: null, noticeMessageIds: [],
  }));
  runtime.state = { ...runtime.state, records: Array.from({ length: 20 }, (_, i) => timed(i + 100)),
    hasOlder: true, recordEvents: events };
  const view = render(<TightbeamChat sessionKey="reading" adapter={{ open: () => runtime }} />);
  const eventKeys = () => [...view.container.querySelectorAll('[data-record-key^="record-event:"]')]
    .map(row => row.getAttribute('data-record-key'));
  expect(eventKeys()).toEqual(['record-event:assignment.opened:fixture-110']);
  const box = screen.getByRole('log');
  readAt(box, 500);
  const anchor = screen.getByText('Message 106').closest('article')!;
  const anchorTop = anchor.getBoundingClientRect().top;
  act(() => runtime.publish({ records: [timed(80), timed(81, 'assistant'), ...runtime.state.records] }));
  expect(screen.getByText('Message 80')).toBeTruthy();
  expect(screen.getByText('Message 81')).toBeTruthy();
  expect(eventKeys()).toHaveLength(11);
  expect(new Set(eventKeys()).size).toBe(11);
  expect(anchor.getBoundingClientRect().top).toBe(anchorTop);
  // A genuine event-only burst remains consecutive once its interval is covered.
  const keys = [...view.container.querySelectorAll('[data-record-key]')].map(row => row.getAttribute('data-record-key'));
  const start = keys.indexOf('record-event:assignment.opened:fixture-85');
  expect(keys.slice(start, start + 10)).toEqual(events.slice(1, 11).map(event => `record-event:${event.eventId}`));
  act(() => runtime.publish({ hasOlder: false }));
  expect(eventKeys()).toContain('record-event:assignment.opened:fixture-10');
  expect(new Set(eventKeys()).size).toBe(eventKeys().length);
});

import { decodePublic019Notice } from '../src/public019';
import { uncoveredRecordEvents } from '../src/sessionRecordEvents';
import type { SessionRecordEvent } from '../src/types';


const timedMessage = (seq: number) => ({ ...message(seq), createdAt: new Date(seq * 1000).toISOString() });
function occurrence(at: number, id = String(at)): SessionRecordEvent {
  return {eventId: id, kind:'assignment.opened', at: at * 1000, sessionKey:'reading',
    record:{type:'assignment',id,detail:'/fixture'}, actorSessionKey:'reading', tiedAs:['opener'], cause:null, noticeMessageIds:[]};
}
const reviewEvents = [80,81,82,83,84,85,86,87,88,89,100,110].map(at => occurrence(at));
function renderedKeys(state: RuntimeState) {
  const viewOnly = new ReadingRuntime();
  viewOnly.state = state;
  const view = render(<TightbeamChat sessionKey="reading" adapter={{open: () => viewOnly}} />);
  const keys = [...view.container.querySelectorAll('[data-record-key]')].map(n=>n.getAttribute('data-record-key')!);
  view.unmount();
  expect(new Set(keys).size).toBe(keys.length);
  return keys;
}
function reviewRuntime(coldFailure: boolean, emptyTail = false, configure?: (transport: ChatTransport) => void) {
  const key = 'reading';
  const profile: TargetProfile = {identity:'fixture:review',label:'Review',capabilities:{newestTail:true,
    stableOlderCursor:true, retainedHistoryAcrossResets:true, orderedTransitions:true, snapshotCoverage:true,
    versionedNotices:true, humanSendDedupe:true, authoritativeTurnProvenance:true}};
  let callbacks: ChangeCallbacks | undefined;
  const controls = {coldFailure, failOlder:false, reads:[] as string[]};
  const earlier = [70,75,85,95].map(timedMessage);
  const attachment = {...earlier[0], clientMessageId:'c_fixture', rowVersion:2,
    attachments:[{assetId:'asset_fixture',mimeType:'text/plain',filename:'test.txt',size:1,delivery:{outcome:'delivered',reason:null}}]};
  const transport: ChatTransport = {
    currentIdentity:()=>({principalKey:'person',deviceId:'browser'}),
    inspectTarget:async()=>profile, readSession:async()=>({sessionKey:key,rowVersion:1,displayName:'Fixture',raw:{}}),
    openChanges:async(_key,cb)=>{callbacks=cb; return {close(){}};},
    proveCoverage:()=>true, sendHuman:async()=>{throw Error('outside fixture');},
    readTail:async()=>{controls.reads.push('tail'); if (controls.coldFailure) throw Error('HTTP 502');
      if (emptyTail) return {records:[],oldestCursor:null,hasOlder:false,coverage:key};
      return {records:Array.from({length:20},(_,i)=>timedMessage(100+i)),oldestCursor:'before-100',hasOlder:true,coverage:key};},
    readOlder:async(_key,cursor)=>{controls.reads.push('older:'+cursor); if (controls.failOlder) throw Error('HTTP 502');
      return {records:earlier,oldestCursor:null,hasOlder:false,coverage:key};},
    readRecordEvents:async()=>({items:reviewEvents,oldestCursor:null,hasOlder:false}),
    readMessage:async(_key,id)=>{controls.reads.push('point:'+id); expect(id).toBe(attachment.id); return attachment;}
  };
  configure?.(transport);
  const runtime = createTightbeamAdapter(transport,profile).open(key);
  return {runtime,transport,controls,emit:(n:Parameters<ChangeCallbacks['onNotice']>[0])=>callbacks!.onNotice(n)};
}
it('bounds equality, undated partial history, and actual exhaustion',()=>{
 const rows = [timedMessage(100),timedMessage(101)];
 const events = [occurrence(99),occurrence(100,'a'),occurrence(100,'b'),occurrence(101)];
 const visible = (r:ConversationRecord[],older:boolean)=>uncoveredRecordEvents(events,r,older).map(e=>e.eventId);
 expect(visible(rows,true)).toEqual(['a','b','101']);
 expect(visible([],true)).toHaveLength(0);
 expect(visible([message(100)],true)).toHaveLength(0);
 expect(visible([],false)).toHaveLength(4);
 expect(visible([{...rows[0],recordEventIds:['a']},rows[1]],true)).not.toContain('a');
});
it('keeps a failed cold tail separately from successful exhaustion',async()=>{
 const {runtime,controls} = reviewRuntime(true);
 try {
  await vi.waitFor(()=>expect(runtime.getSnapshot().recordEvents).toHaveLength(12));
  const before = runtime.getSnapshot();
  expect(before.conversationError).toMatch(/502/);
  expect(before.records).toHaveLength(0);
  const beforeCount=renderedKeys(before).filter(k=>k.startsWith('record-event:')).length;
  expect(beforeCount).toBe(0);
  expect(before.conversationHistoryFloor).toBeNull();
  controls.coldFailure=false;
  await runtime.rebuild({restart:true});
  await vi.waitFor(()=>expect(runtime.getSnapshot().hasOlder).toBe(true));
  const afterCount=renderedKeys(runtime.getSnapshot()).filter(k=>k.startsWith('record-event:')).length;
  console.log('COLD',JSON.stringify({hasOlderAtFailure:before.hasOlder,beforeCount,afterCount}));
  expect(afterCount).toBe(2);
 } finally {runtime.dispose();}
});
it('preserves page coverage across out-of-window point delivery, a failed older page and same-cursor retry',async()=>{
 const {runtime,controls,emit} = reviewRuntime(false);
 try {
  await vi.waitFor(()=>expect(runtime.getSnapshot().recordEvents).toHaveLength(12));
  const trace:Record<string,unknown>={};
  const rows=()=>renderedKeys(runtime.getSnapshot());
  const count=(keys:string[])=>keys.filter(k=>k.startsWith('record-event:')).length;
  trace.initial=count(rows()); expect(trace.initial).toBe(2);
  emit({operation:'record-event',event:occurrence(115,'live')});
  emit({operation:'record-event',event:occurrence(115,'live')});
  emit({operation:'upsert',record:timedMessage(120)});
  trace.live=count(rows()); expect(trace.live).toBe(3);
  const refs={sessionKey:'reading',messageId:'message-70'};
  emit(decodePublic019Notice({type:'change',schemaVersion:2,class:'message.attachment_delivery.updated',
    refs,payload:{...refs,assetId:'asset_fixture',clientMessageId:'c_fixture'}},'reading'));
  await vi.waitFor(()=>expect(runtime.getSnapshot().records.some(r=>r.id==='message-70')).toBe(true));
  const point=rows();
  trace.point=count(point); trace.pageReadsAtPoint=controls.reads.filter(x=>x.startsWith('older:')).length;
  expect(trace.point).toBe(3);
  expect(runtime.getSnapshot().conversationHistoryFloor).toBe(100_000);
  trace.betweenIsMissing=!point.includes('message-85'); trace.hasOlder=runtime.getSnapshot().hasOlder;
  controls.failOlder=true; await runtime.loadOlder(); expect(runtime.getSnapshot().historyError).toMatch(/502/);
  trace.failed=count(rows()); expect(trace.failed).toBe(3); controls.failOlder=false; await runtime.loadOlder();
  const final=rows(); trace.retried=count(final);
  trace.olderReads=controls.reads.filter(x=>x.startsWith('older:')); trace.pointReads=controls.reads.filter(x=>x.startsWith('point:'));
  console.log('POINT',JSON.stringify(trace));
  expect(trace.pageReadsAtPoint).toBe(0); expect(trace.hasOlder).toBe(true);
  expect(trace.betweenIsMissing).toBe(true); expect(final).toContain('message-85');
  expect(trace.olderReads).toEqual(['older:before-100','older:before-100']);
  expect(trace.pointReads).toEqual(['point:message-70']); expect(trace.retried).toBe(13);
 } finally {runtime.dispose();}
});

it('reveals genuine event-only history after a successful empty terminal message page', async () => {
  const {runtime} = reviewRuntime(false, true);
  try {
    await vi.waitFor(() => expect(runtime.getSnapshot().recordEvents).toHaveLength(12));
    expect(runtime.getSnapshot().records).toHaveLength(0);
    expect(runtime.getSnapshot().conversationHistoryFloor).toBe(-Infinity);
    expect(renderedKeys(runtime.getSnapshot()).filter(key => key.startsWith('record-event:'))).toHaveLength(12);
  } finally { runtime.dispose(); }
});

it('reconnect with a shorter tail and a preserved older cursor',async()=>{
 const {runtime,transport,controls}=reviewRuntime(false);
 try {
  await vi.waitFor(()=>expect(runtime.getSnapshot().recordEvents).toHaveLength(12));
  const count=()=>renderedKeys(runtime.getSnapshot()).filter(k=>k.startsWith('record-event:')).length;
  const initial=count();
  transport.readTail=async()=>({records:[timedMessage(119)],oldestCursor:null,hasOlder:false,coverage:'reading'});
  await runtime.rebuild({restart:true});
  const before=count(), pageable=runtime.getSnapshot().hasOlder;
  expect(before).toBe(initial); expect(pageable).toBe(true);
  expect(runtime.getSnapshot().conversationHistoryFloor).toBe(100_000);
  await runtime.loadOlder();
  console.log('SHORT',JSON.stringify({initial,before,pageable,after:count(),olderReads:controls.reads.filter(x=>x.startsWith('older:'))}));
 } finally {runtime.dispose();}
});

it('reconnect with separated successful windows and a failed bridge page',async()=>{
 const {runtime,transport,emit}=reviewRuntime(false);
 try {
  await vi.waitFor(()=>expect(runtime.getSnapshot().recordEvents).toHaveLength(12));
  const ids=()=>renderedKeys(runtime.getSnapshot());
  transport.readTail=async()=>({records:[timedMessage(200),timedMessage(201)],oldestCursor:'before-200',hasOlder:true,coverage:'reading'});
  let fail=true;const reads:string[]=[];
  transport.readOlder=async(_k,cursor)=>{
   reads.push(cursor);
   if(fail) throw Error('HTTP 502');
   return {records:[timedMessage(119),timedMessage(145),timedMessage(155)],oldestCursor:'before-119',hasOlder:true,coverage:'reading'};
  };
  await runtime.rebuild({restart:true});
  emit({operation:'record-event',event:occurrence(150,'in-gap')});
  await vi.waitFor(()=>expect(runtime.getSnapshot().recordEvents?.some(e=>e.eventId==='in-gap')).toBe(true));
  const before=ids(),err=runtime.getSnapshot().historyError,old=before.includes('message-100'),tail=before.includes('message-201');
  expect(before).not.toContain('record-event:in-gap');
  expect(before).toContain('record-event:100');
  fail=false; await runtime.loadOlder();
  const after=ids(); expect(after).toContain('record-event:in-gap');
  console.log('GAP',JSON.stringify({old,tail,error:err,eventBefore:before.includes('record-event:in-gap'),neighborsBefore:before.includes('message-145'),eventAfter:after.includes('record-event:in-gap'),neighborsAfter:after.includes('message-145'),reads}));
 } finally {runtime.dispose();}
});

it('cursor-capable reusable feed retries the page between two successful windows',async()=>{
 let release!:()=>void;
 const opening=new Promise<void>(resolve=>{release=resolve;});
 const reads:string[]=[];
 let later=false, bridgeFails=true;
 const {runtime}=reviewRuntime(false,false,t=>{
  t.openChanges=async()=>{await opening;return {close(){}};};
  t.readRecordEvents=async()=>({items:later?[...reviewEvents,...Array.from({length:10},(_,i)=>occurrence(170+i,'mid-'+i))]:reviewEvents,oldestCursor:null,hasOlder:false});
  t.readTail=async()=>{
   const lo=later?200:100;reads.push('tail-'+lo);
   return {records:Array.from({length:50},(_,i)=>timedMessage(lo+i)),oldestCursor:'before-'+lo,newestCursor:'after-'+(lo+49),hasOlder:true,hasNewer:false,coverage:'reading'};
  };
  t.readAfter=async(_key,cursor)=>{
   reads.push(cursor);
   return {records:[],oldestCursor:null,newestCursor:cursor,hasOlder:false,hasNewer:false,coverage:'reading'};
  };
  t.readOlder=async(_key,cursor)=>{
   reads.push(cursor);
   if(bridgeFails) throw Error('HTTP 502');
   return {records:Array.from({length:50},(_,i)=>timedMessage(150+i)),oldestCursor:'before-150',newestCursor:'after-199',hasOlder:true,hasNewer:false,coverage:'reading'};
  };
 });
 try {
  await vi.waitFor(()=>expect(runtime.getSnapshot().records).toHaveLength(50));
  release();
  await vi.waitFor(()=>expect(reads).toContain('after-149'),{timeout:3000});
  later=true;await runtime.rebuild({restart:true});
  await vi.waitFor(()=>expect(runtime.getSnapshot().recordEvents?.length).toBe(22));
  const before=renderedKeys(runtime.getSnapshot());
  expect(before.filter(k=>k.startsWith('record-event:mid-'))).toHaveLength(0);
  expect(before).toContain('record-event:100');
  const warning=runtime.getSnapshot().historyError;
  bridgeFails=false;
  await runtime.loadOlder();const after=renderedKeys(runtime.getSnapshot());
  console.log('CURSOR-CAPABLE', JSON.stringify({reads,warning,prior:before.includes('message-100'),recent:before.includes('message-249'),premature:before.filter(k=>k.startsWith('record-event:mid-')).length,neighborsBefore:before.includes('message-174')||before.includes('message-176'),neighborsAfter:after.includes('message-174')&&after.includes('message-176'),afterEvent:after.filter(k=>k.startsWith('record-event:mid-')).length}));
  expect(after.filter(k=>k.startsWith('record-event:mid-'))).toHaveLength(10);
  expect(reads).toEqual(['tail-100','after-149','tail-200','before-200','before-200']);
  expect(warning).toMatch(/502/);expect(before).not.toContain('message-174');expect(after).toContain('message-174');
 } finally {runtime.dispose();}
});

it.each(['older-cursor','forward-page'] as const)('reconnect coverage is tied to the successful cursor: %s',async(kind)=>{
 let release!:()=>void;
 const opening=new Promise<void>(resolve=>{release=resolve;});
 const reads:string[]=[];
 const old=kind==='older-cursor';
 const rows=(a:number,b:number)=>Array.from({length:b-a+1},(_,i)=>timedMessage(a+i));
 let later=false;
 let failOld=true, realBridgeReady=false;
 const readEvents=()=>[occurrence(110,'confirmed-old'),...(old?[]:[occurrence(160,'forward-confirmed')]),
    ...(later?[occurrence(185,'unread-gap'),occurrence(205,'confirmed-new')]:[])];
 const {runtime}=reviewRuntime(false,false,t=>{
  t.openChanges=async()=>{await opening;return {close(){}};};
  t.readRecordEvents=async()=>({items:readEvents(),oldestCursor:null,hasOlder:false});
  t.readTail=async()=>{
   const lo=later?200:100;reads.push('tail-'+lo);
   return {records:rows(lo,lo+49),oldestCursor:'before-'+lo,newestCursor:'after-'+(lo+49),hasOlder:true,hasNewer:false,coverage:'reading'};
  };
  t.readAfter=async(_key,cursor)=>{
   reads.push(cursor);
   return {records:old?[]:rows(150,179),oldestCursor:old?null:'before-150',newestCursor:old?cursor:'after-179',hasOlder:true,hasNewer:false,coverage:'reading'};
  };
  t.readOlder=async(_key,cursor)=>{
   reads.push(cursor);
   if(cursor==='before-100') {
    if(failOld) throw Error('HTTP 502: older 100');
    return {records:rows(50,99),oldestCursor:'before-50',newestCursor:'after-99',hasOlder:false,hasNewer:false,coverage:'reading'};
   }
   if(cursor==='before-200') {
    if(!realBridgeReady) throw Error('HTTP 502: missing bridge');
    return {records:rows(150,199),oldestCursor:'before-150',newestCursor:'after-199',hasOlder:true,hasNewer:false,coverage:'reading'};
   }
   throw Error('unexpected cursor: '+cursor);
  };
 });
 const view=()=>{
  const ss=runtime.getSnapshot(), keys=renderedKeys(ss);
  const has=(k:string)=>keys.includes(k);
  return {oldEvent:has('record-event:confirmed-old'),newEvent:has('record-event:confirmed-new'),forwardEvent:has('record-event:forward-confirmed'),gapEvent:has('record-event:unread-gap'),
    lastForward:has('message-179'),forwardNeighbor:has('message-160'),gapNeighbor:has('message-186'),olderMessage:has('message-75'),pageable:ss.hasOlder,warning:ss.historyError??null};
 };
 try{
  await vi.waitFor(()=>expect(runtime.getSnapshot().records).toHaveLength(50));
  release(); await vi.waitFor(()=>expect(reads).toContain('after-149'),{timeout:3000});
  if(!old) await vi.waitFor(()=>expect(runtime.getSnapshot().records.some(r=>r.id==='message-179')).toBe(true));
  const before=view();
  if(old) {
   await runtime.loadOlder();
   expect(runtime.getSnapshot().historyError).toMatch(/502/);
  }
  later=true;await runtime.rebuild({restart:true});
  await vi.waitFor(()=>expect(runtime.getSnapshot().recordEvents?.some(e=>e.eventId==='unread-gap')).toBe(true));
  const separated=view();
  if(old) {failOld=false;await runtime.loadOlder();}
  const after=view();
  const readsAtFailure=[...reads];
  realBridgeReady=true;await runtime.loadOlder();const next=view();
  console.log('FOLLOW-THROUGH',JSON.stringify({kind,reads,before,separated,after,next}));
  if(old){
    expect(after.gapEvent).toBe(false);expect(after.pageable).toBe(true);expect(after.warning).toMatch(/502/);
    expect(next.gapNeighbor).toBe(true);expect(next.gapEvent).toBe(true);
    expect(reads).toEqual([...readsAtFailure, 'before-200']);
  } else {
    expect(separated.forwardEvent).toBe(true);expect(next.forwardEvent).toBe(true);
    expect(next.gapNeighbor).toBe(true);expect(next.gapEvent).toBe(true);expect(reads.at(-1)).toBe('before-200');
  }
  expect(separated.oldEvent).toBe(true);expect(separated.newEvent).toBe(true);expect(separated.gapNeighbor).toBe(false);
  if(old){expect(after.olderMessage).toBe(true);expect(reads).toEqual(['tail-100','after-149','before-100','tail-200','before-200','before-100','before-200']);}
  else {expect(before.forwardEvent).toBe(true);expect(separated.lastForward).toBe(true);expect(separated.forwardNeighbor).toBe(true);}
 }finally {runtime.dispose();}
});

it('retires failed cursors covered by a successful terminal restore page', async () => {
  const {runtime, transport} = reviewRuntime(false);
  const reads: string[] = [];
  try {
    await vi.waitFor(() => expect(runtime.getSnapshot().recordEvents).toHaveLength(12));
    transport.readOlder = async (_key, cursor) => { reads.push(cursor); throw new Error('HTTP 502'); };
    await runtime.loadOlder();
    transport.readTail = async () => ({records:[timedMessage(200),timedMessage(201)],
      oldestCursor:'before-200',hasOlder:true,coverage:'reading'});
    transport.readOlder = async (_key, cursor) => { reads.push(cursor); return {
      records:Array.from({length:150},(_,i)=>timedMessage(50+i)),oldestCursor:null,hasOlder:false,coverage:'reading'}; };
    await runtime.rebuild({restart:true});
    expect(runtime.getSnapshot().hasOlder).toBe(false);
    expect(runtime.getSnapshot().historyError).toBeUndefined();
    expect(runtime.getSnapshot().conversationHistoryFloor).toBe(-Infinity);
    await runtime.loadOlder();
    expect(reads).toEqual(['before-100','before-200']);
  } finally { runtime.dispose(); }
});

it('an open edge does not retire the Retry for rows still exclusively before that edge',async()=>{
 const tokens={old:'5yL/8k+n==',bridge:'HZ3f.A1',after:'wP/+X',newest:'mXX.3'};
 const records=(a:number)=>Array.from({length:50},(_,i)=>timedMessage(a+i));
 let resumed=false,olderHealthy=false,ready!:()=>void;
 const opening=new Promise<void>(resolve=>{ready=resolve;});
 const reads:string[]=[];
 const {runtime}=reviewRuntime(false,false,t=>{
  t.openChanges=async()=>{await opening;return {close(){}};};
  t.readTail=async()=>{
   const from=resumed?150:100;reads.push('tail '+from);
   return {records:records(from),oldestCursor:resumed?tokens.bridge:tokens.old,newestCursor:resumed?tokens.newest:tokens.after,hasOlder:true,hasNewer:false,coverage:'reading'};
  };
  t.readAfter=async(_k,cursor)=>{reads.push(cursor);return {records:[],oldestCursor:null,newestCursor:cursor,hasOlder:false,hasNewer:false,coverage:'reading'};};
  t.readOlder=async(_k,cursor)=>{
   reads.push(cursor);
   if(cursor===tokens.bridge)return {records:records(100),oldestCursor:tokens.old,newestCursor:tokens.after,hasOlder:true,hasNewer:false,coverage:'reading'};
   if(cursor!==tokens.old)throw Error('Unexpected cursor');
   if(!olderHealthy)throw Error('HTTP 502 on older messages');
   return {records:records(50),oldestCursor:null,newestCursor:null,hasOlder:false,hasNewer:false,coverage:'reading'};
  };
 });
 function snapshot(){
  const rs=runtime.getSnapshot(),v=new ReadingRuntime();v.state=rs;
  const view=render(<TightbeamChat sessionKey="reading" adapter={{open:()=>v}}/>);
  const state={retry:!!view.queryByRole('button',{name:/^retry$/i}),earlierError:rs.historyError??null,
    hasOlder:rs.hasOlder,received99:!!view.container.querySelector('[data-record-key="message-99"]'),
    visible80:!!view.container.querySelector('[data-record-key="record-event:80"]')};
  view.unmount();return state;
 }
 try{
  await vi.waitFor(()=>expect(runtime.getSnapshot().records).toHaveLength(50));
  ready();await vi.waitFor(()=>expect(reads).toContain(tokens.after),{timeout:3000});
  await runtime.loadOlder();const failed=snapshot();
  resumed=true;await runtime.rebuild({restart:true});const restored=snapshot();
  const callsAtRestore=[...reads];
  await runtime.loadOlder();const actuallyFailed=snapshot();
  olderHealthy=true;await runtime.loadOlder();const actuallyAnswered=snapshot();
  console.log('OPEN-EDGE',JSON.stringify({failed,restored,actuallyFailed,actuallyAnswered,callsAtRestore,reads}));
  expect(failed.retry).toBe(true);expect(restored.retry).toBe(true);
  expect(restored.earlierError).toMatch(/502/);
  expect(restored.received99).toBe(false);expect(restored.visible80).toBe(false);
  expect(actuallyFailed.retry).toBe(true);expect(actuallyAnswered.retry).toBe(false);
  expect(actuallyAnswered.received99).toBe(true);expect(actuallyAnswered.visible80).toBe(true);
  expect(callsAtRestore).toEqual(['tail 100',tokens.after,tokens.old,'tail 150',tokens.bridge]);
  expect(reads).toEqual([...callsAtRestore,tokens.old,tokens.old]);
 }finally{runtime.dispose();}
});
