import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PUSH_GAP, stickyCardTop } from '../src/pinnedPromptLayout';
import { ScrollPinnedPrompts, type ScrollPinnedPrompt, type ScrollPinnedPromptsHandle } from '../src/ScrollPinnedPrompts';

// A transcript laid out by hand: the viewport is 600px tall at the top of the page and the
// pin line is 10px below it. jsdom lays nothing out, so the test stands in for the browser:
// rows are where `layout` says, each rail is its row's box extended by the reach the
// component wrote, and each card is where a browser draws a sticky box inside that rail
// (`stickyCardTop`). The component only ever reads those boxes, as it does in a browser.
const initialLayout: Record<string, { top: number; height: number; left: number; width: number }> = {
  A: { top: 100, height: 300, left: 120, width: 240 },
  B: { top: 1000, height: 60, left: 200, width: 160 },
  C: { top: 1300, height: 200, left: 150, width: 210 },
};
let layout = structuredClone(initialLayout);
const PIN_LINE = 10;
// The scroller's content is 2400px longer than its 600px viewport.
const SCROLL_HEIGHT = 3000;
/** A card's height at each line cap: one or two lines of summary text plus padding. */
const cardHeight = () => viewport.style.getPropertyValue('--tb-chat-pin-lines') === '1' ? 51.5 : 71;
const prompts: ScrollPinnedPrompt[] = ['A', 'B', 'C'].map(key => ({
  identity: `send:${key}`, text: key === 'B' ? 'Short prompt' : `Prompt ${key} `.repeat(40).trim(),
  scrollKey: key, targetId: `target-${key}`,
}));

let scrollTop = 0;
let paneWidth = 800;
let root: HTMLElement;
let viewport: HTMLElement;
const rows = new Map<string, HTMLElement>();
// As in Chat, the component is given one viewport ref and one row lookup for its whole life.
const viewportRef: { current: HTMLElement | null } = { current: null };
const getRow = (key: string) => rows.get(key);

function rect(top: number, height: number, left = 0, width = 400): DOMRect {
  return { top, bottom: top + height, left, right: left + width, width, height, x: left, y: top,
    toJSON: () => ({}) } as DOMRect;
}

function addRow(key: string): HTMLElement {
  const row = document.createElement('article');
  row.className = 'tb-chat-bubble tb-chat-bubble-human';
  row.id = `target-${key}`;
  row.dataset.scrollKey = key;
  const body = document.createElement('div');
  body.className = 'tb-chat-bubble-body';
  body.textContent = `Bubble ${key}`;
  row.append(body);
  rows.set(key, row);
  return row;
}

beforeEach(() => {
  layout = structuredClone(initialLayout);
  scrollTop = 0;
  paneWidth = 800;
  root = document.createElement('section');
  root.className = 'tb-chat';
  root.style.setProperty('--tb-chat-floating-prompt-top', `${PIN_LINE}px`);
  viewport = document.createElement('div');
  viewport.className = 'tb-chat-viewport';
  const content = document.createElement('div');
  viewport.append(content);
  for (const key of ['A', 'B', 'C']) content.append(addRow(key));
  root.append(viewport);
  document.body.append(root);
  viewportRef.current = viewport;
  Object.defineProperty(viewport, 'scrollTop', { configurable: true, get: () => scrollTop, set: value => { scrollTop = value; } });
  Object.defineProperty(viewport, 'clientWidth', { configurable: true, get: () => paneWidth });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === viewport || this === root) return rect(0, 600);
    if (this === viewport.firstElementChild) return rect(-scrollTop, SCROLL_HEIGHT);
    const rowOf = this.closest<HTMLElement>('[data-scroll-key]');
    const box = rowOf && rows.get(rowOf.dataset.scrollKey!) === rowOf ? layout[rowOf.dataset.scrollKey!] : undefined;
    if (!box || !rowOf) return rect(0, 0);
    if (this === rowOf) return rect(box.top - scrollTop, box.height, box.left, box.width);
    const rail = this.closest<HTMLElement>('.tb-chat-pinned-rail');
    if (!rail) return rect(0, 0);
    const railHeight = box.height + (Number.parseFloat(rail.style.getPropertyValue('--tb-chat-pinned-rest')) || 0);
    if (this === rail) return rect(box.top - scrollTop, railHeight, box.left, box.width);
    if (this.classList.contains('tb-chat-pinned-card')) {
      return rect(stickyCardTop(scrollTop, box.top, railHeight, cardHeight(), PIN_LINE), cardHeight(), box.left, box.width);
    }
    return rect(0, 0);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  root.remove();
  rows.clear();
  vi.restoreAllMocks();
});

function mount(handlers: { onJump?: (prompt: ScrollPinnedPrompt) => void; onDismiss?: () => void } = {},
  list: ScrollPinnedPrompt[] = prompts, handle?: { current: ScrollPinnedPromptsHandle | null }) {
  const host = document.createElement('div');
  root.append(host);
  return render(<ScrollPinnedPrompts ref={handle} prompts={list} viewport={viewportRef}
    getRow={getRow} onJump={handlers.onJump ?? (() => {})} onDismiss={handlers.onDismiss ?? (() => {})} />,
  { container: host });
}

function observeResizes(): { notify: () => void } {
  const callbacks: ResizeObserverCallback[] = [];
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { callbacks.push(callback); }
    observe() {} unobserve() {} disconnect() {}
  });
  return { notify: () => act(() => { for (const callback of callbacks) callback([], {} as ResizeObserver); }) };
}

function scrollTo(position: number) {
  scrollTop = position;
  act(() => { fireEvent.scroll(viewport); });
}

const cardFor = (key: string) => rows.get(key)!.querySelector<HTMLElement>(':scope > .tb-chat-pinned-rail > .tb-chat-pinned-card');
const seen = (key: string) => cardFor(key)?.hasAttribute('data-pinned') ?? false;
const overlap = (a: DOMRect, b: DOMRect) => Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);

describe('pinned prompt cards', () => {
  it('puts each card inside its own prompt\'s row, for the prompts near the pin line only', () => {
    mount();
    // Above the first prompt: the next two are ready, unseen.
    expect(['A', 'B', 'C'].map(key => !!cardFor(key))).toEqual([true, true, false]);
    expect(['A', 'B', 'C'].map(seen)).toEqual([false, false, false]);
    scrollTo(1500);
    expect(['A', 'B', 'C'].map(key => !!cardFor(key))).toEqual([false, true, true]);
    // Nothing is drawn outside the rows, and no original is copied, moved or taken out of the page.
    expect(root.querySelector('.tb-chat-pinned-layer, .tb-chat-pinned-slot, .tb-chat-pinned-copy')).toBeNull();
    expect(document.querySelectorAll('.tb-chat-pinned-rail').length).toBe(2);
    for (const row of rows.values()) {
      expect(row.style.display + row.style.visibility + row.style.transform + row.style.position + row.style.top).toBe('');
      expect(row.hasAttribute('data-pinned-original')).toBe(false);
      expect(row.querySelector('.tb-chat-bubble-body')!.textContent).toBe(`Bubble ${row.dataset.scrollKey}`);
    }
  });

  it('runs each rail to just above the next prompt, and the latest prompt\'s to the end of the conversation', () => {
    mount();
    scrollTo(1200);
    const reach = (key: string) => Number.parseFloat(cardFor(key)!.parentElement!.style.getPropertyValue('--tb-chat-pinned-rest'));
    expect(reach('A')).toBe(layout.B.top - PUSH_GAP - (layout.A.top + layout.A.height));
    expect(reach('B')).toBe(layout.C.top - PUSH_GAP - (layout.B.top + layout.B.height));
    expect(reach('C')).toBe(SCROLL_HEIGHT - (layout.C.top + layout.C.height));
  });

  it('follows the transcript when it is laid out again', () => {
    const resizes = observeResizes();
    mount();
    scrollTo(500);
    const rail = cardFor('A')!.parentElement!;
    const before = Number.parseFloat(rail.style.getPropertyValue('--tb-chat-pinned-rest'));
    // The reply under A grows by 120px, moving B down.
    layout.B = { ...layout.B, top: layout.B.top + 120 };
    resizes.notify();
    expect(Number.parseFloat(rail.style.getPropertyValue('--tb-chat-pinned-rest'))).toBe(before + 120);
  });

  it('holds every invariant at every scroll position, down and back up', () => {
    mount();
    const failures: string[] = [];
    const positions: number[] = [];
    for (let position = 0; position <= 2400; position += 5.5) positions.push(position);
    for (let position = 2400; position >= 0; position -= 9.5) positions.push(position);
    for (let jump = 0; jump < 80; jump++) positions.push(Math.round(Math.abs(Math.sin((jump + 1) * 12.9898) * 43758.5453) % 1 * 2400));
    let shown = 0;
    for (const position of positions) {
      scrollTo(position);
      const keys = ['A', 'B', 'C'];
      let atLine = 0;
      for (const key of keys) {
        const card = cardFor(key);
        const prompt = rows.get(key)!.getBoundingClientRect();
        if (!card) {
          // A prompt past the line whose turn is still under it must have its card.
          const index = keys.indexOf(key);
          const turnEnd = index + 1 < keys.length ? layout[keys[index + 1]].top - PUSH_GAP - position : SCROLL_HEIGHT - position;
          if (prompt.top < PIN_LINE - 1 && turnEnd > PIN_LINE + cardHeight()) failures.push(`${position}: ${key} has no card`);
          continue;
        }
        const box = card.getBoundingClientRect();
        const held = box.top - prompt.top > .5;
        const covers = prompt.bottom <= box.bottom + 1.5;
        if (seen(key) !== (held && covers)) failures.push(`${position}: ${key} seen=${seen(key)} held=${held} covers=${covers}`);
        if (!seen(key)) continue;
        shown++;
        if (box.top > PIN_LINE + 1e-9) failures.push(`${position}: ${key} below the pin line`);
        if (Math.abs(box.top - PIN_LINE) < 1e-9) atLine++;
        if (box.left !== prompt.left || box.width !== prompt.width) failures.push(`${position}: ${key} not its prompt's box`);
        for (const other of keys) {
          if (other === key) continue;
          if (overlap(box, rows.get(other)!.getBoundingClientRect()) > 1e-9) failures.push(`${position}: ${key} reaches into prompt ${other}`);
          const otherCard = cardFor(other);
          if (otherCard && seen(other) && overlap(box, otherCard.getBoundingClientRect()) > 1e-9) failures.push(`${position}: ${key} reaches into card ${other}`);
        }
      }
      if (atLine > 1) failures.push(`${position}: two cards at the pin line`);
    }
    expect(failures.slice(0, 5)).toEqual([]);
    expect(shown).toBeGreaterThan(400);
  }, 30000);

  it('shows a tall prompt\'s card only once the card covers what is left of the prompt', () => {
    mount();
    // A's top crosses the pin line at 90, but 300px of it still shows: the prompt itself is in view.
    scrollTo(200);
    expect(seen('A')).toBe(false);
    scrollTo(316);
    expect(seen('A')).toBe(false);
    // 400 - 318 = 82px left, the card's 71px below the 10px pin line, within rounding.
    scrollTo(318);
    expect(seen('A')).toBe(true);
    expect(cardFor('A')!.getBoundingClientRect().top).toBe(PIN_LINE);
    // Scrolling back gives the prompt back.
    scrollTo(300);
    expect(seen('A')).toBe(false);
  });

  it('eases a prompt\'s text into its summary over the last 48px of its shrink, and pins as the ease completes', () => {
    mount();
    const ease = () => Number(rows.get('A')!.style.getPropertyValue('--tb-chat-pin-ease') || '0');
    // Still shrinking, more than 48px from its resting place: its own text, untouched.
    scrollTo(250);
    expect(ease()).toBe(0);
    expect(rows.get('A')!.hasAttribute('data-pinned-prompt')).toBe(false);
    // 400 - 295 = 105px left; it rests at 81, less a pixel and a half of rounding: about half way.
    scrollTo(295);
    expect(ease()).toBeCloseTo(1 - (105 - 81 - 1.5) / 48, 2);
    expect(seen('A')).toBe(false);
    scrollTo(310);
    expect(ease()).toBeCloseTo(1 - (90 - 81 - 1.5) / 48, 2);
    // At rest it is the summary, and the row knows its box has taken over.
    scrollTo(319);
    expect(ease()).toBe(1);
    expect(seen('A')).toBe(true);
    expect(rows.get('A')!.hasAttribute('data-pinned-prompt')).toBe(true);
    // Back up: the same numbers the other way.
    scrollTo(295);
    expect(ease()).toBeCloseTo(1 - (105 - 81 - 1.5) / 48, 2);
    expect(rows.get('A')!.hasAttribute('data-pinned-prompt')).toBe(false);
    scrollTo(0);
    expect(rows.get('A')!.style.getPropertyValue('--tb-chat-pin-ease')).toBe('');
  });

  it('marks the transcript for its one fixed cut and gives a prompt its layers, placing nothing itself', () => {
    mount();
    // The stylesheet cuts a marked transcript at the pin line. Script only marks it and names the line.
    expect(viewport.hasAttribute('data-pinned-prompts')).toBe(true);
    expect(viewport.style.getPropertyValue('--tb-chat-pin-line')).toBe('10px');
    // Under the box in the rail: the layers that paint the row's surface, then its border and shadow.
    const rail = cardFor('A')!.parentElement!;
    expect([...rail.children].map(child => child.className)).toEqual([
      'tb-chat-pinned-surface', 'tb-chat-pinned-outline', 'tb-chat-pinned-outline-end', 'tb-chat-pinned-card']);
    expect(rail.querySelectorAll('[aria-hidden="true"]').length).toBeGreaterThanOrEqual(3);
    // Nothing on the row places, clips, marks or moves it: at rest, or held under the cut.
    const marks = () => [...rows.get('A')!.attributes].map(attribute => attribute.name).filter(name => name.startsWith('data-pinned'));
    expect(rows.get('A')!.style.length).toBe(0);
    expect(marks()).toEqual([]);
    scrollTo(200);
    expect(rows.get('A')!.style.length).toBe(0);
    expect(marks()).toEqual([]);
  });

  it('hands off from one prompt to the next with the push gap, and back', () => {
    mount();
    scrollTo(900);
    expect(cardFor('A')!.getBoundingClientRect().top).toBe(PIN_LINE);
    // B's top, less the gap, meets A's card at 911; from there they move together.
    scrollTo(941);
    const pushed = cardFor('A')!.getBoundingClientRect();
    expect(pushed.top).toBe(PIN_LINE - 30);
    expect(rows.get('B')!.getBoundingClientRect().top - pushed.bottom).toBe(PUSH_GAP);
    expect(seen('A')).toBe(true);
    expect(seen('B')).toBe(false);
    // B is shorter than its card: it pins as it crosses the line.
    scrollTo(992);
    expect(seen('B')).toBe(true);
    expect(cardFor('B')!.getBoundingClientRect().top).toBe(PIN_LINE);
    scrollTo(941);
    expect(seen('B')).toBe(false);
    expect(cardFor('A')!.getBoundingClientRect().top).toBe(PIN_LINE - 30);
  });

  it('tells follow-scroll where a prompt settles: its bottom on its card\'s bottom', () => {
    const handle = createRef<ScrollPinnedPromptsHandle>();
    mount({}, prompts, handle);
    expect(handle.current!.settledBottom('A')).toBe(PIN_LINE + 71);
    // C has no card yet: it is measured in place, and nothing is left behind.
    expect(cardFor('C')).toBeNull();
    expect(handle.current!.settledBottom('C')).toBe(PIN_LINE + 71);
    expect(rows.get('C')!.querySelector('.tb-chat-pinned-rail')).toBeNull();
    expect(handle.current!.settledBottom('missing')).toBeUndefined();
    // Parked there, the card is what the reader sees.
    scrollTo(layout.A.top + layout.A.height - handle.current!.settledBottom('A')!);
    expect(seen('A')).toBe(true);
  });

  it('leaves a folded canvas without pinning, then pins at the same scroll position when widened', () => {
    const resizes = observeResizes();
    const handle = createRef<ScrollPinnedPromptsHandle>();
    paneWidth = 378;
    mount({}, prompts, handle);
    scrollTo(500);
    expect(viewport.querySelector('.tb-chat-pinned-rail')).toBeNull();
    expect(viewport.hasAttribute('data-pinned-prompts')).toBe(false);
    expect(handle.current!.settledBottom('A')).toBeUndefined();
    paneWidth = 400;
    resizes.notify();
    expect(seen('A')).toBe(true);
    expect(viewport.dataset.pinResize).toBe('enter');
    expect(viewport.style.getPropertyValue('--tb-chat-pin-lines')).toBe('1');
  });

  it('fades the active pin before removing its rail, and cancels removal if the pane widens', () => {
    vi.useFakeTimers();
    try {
      const resizes = observeResizes();
      const handle = createRef<ScrollPinnedPromptsHandle>();
      mount({}, prompts, handle);
      scrollTo(500);
      paneWidth = 399;
      resizes.notify();
      expect(seen('A')).toBe(true);
      expect(viewport.dataset.pinResize).toBe('exit');
      expect(handle.current!.settledBottom('A')).toBeUndefined();
      const duration = parseFloat(viewport.style.getPropertyValue('--tb-chat-pin-resize-duration'));
      expect(duration).toBeGreaterThan(0);
      act(() => vi.advanceTimersByTime(duration / 2));
      paneWidth = 800;
      resizes.notify();
      act(() => vi.advanceTimersByTime(duration));
      expect(seen('A')).toBe(true);
      expect(viewport.dataset.pinResize).toBeUndefined();
      paneWidth = 378;
      resizes.notify();
      act(() => vi.advanceTimersByTime(duration));
      expect(viewport.querySelector('.tb-chat-pinned-rail')).toBeNull();
      expect(rows.get('A')!.hasAttribute('data-pinned-prompt')).toBe(false);
      expect(viewport.hasAttribute('data-pinned-prompts')).toBe(false);
      scrollTo(1100);
      expect(viewport.querySelector('.tb-chat-pinned-card')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('detaches the fading rail before restoring opacity, safe-area geometry and line cap', () => {
    vi.useFakeTimers();
    const mutations = new MutationObserver(() => {});
    try {
      const resizes = observeResizes();
      paneWidth = 400;
      root.style.setProperty('--tb-chat-floating-prompt-top', '92px');
      mount();
      scrollTo(500);
      const rail = cardFor('A')!.parentElement!;
      const content = viewport.firstElementChild!;
      // The pin inset adds 10px to the 82px safe area until the rail is gone.
      vi.spyOn(content, 'getBoundingClientRect').mockImplementation(() =>
        rect((viewport.hasAttribute('data-pinned-prompts') ? 92 : 82) - scrollTop, SCROLL_HEIGHT));
      const readingTop = content.getBoundingClientRect().top;
      expect(seen('A')).toBe(true);
      paneWidth = 399;
      resizes.notify();
      expect(viewport.dataset.pinResize).toBe('exit');
      expect(viewport.style.getPropertyValue('--tb-chat-pin-line')).toBe('92px');
      expect(viewport.style.getPropertyValue('--tb-chat-pin-lines')).toBe('1');
      mutations.observe(viewport, { subtree: true, childList: true, attributes: true });
      const duration = parseFloat(viewport.style.getPropertyValue('--tb-chat-pin-resize-duration'));
      act(() => vi.advanceTimersByTime(duration));
      const changes = mutations.takeRecords();
      const removal = changes.findIndex(change => [...change.removedNodes].includes(rail));
      expect(removal).toBeGreaterThanOrEqual(0);
      for (const attr of ['data-pin-resize', 'data-pinned-prompts', 'style']) {
        expect(changes.findIndex(change => change.target === viewport && change.attributeName === attr)).toBeGreaterThan(removal);
      }
      expect(content.getBoundingClientRect().top).toBe(readingTop);
      expect(viewport.dataset.pinResize).toBeUndefined();
      expect(viewport.style.getPropertyValue('--tb-chat-pin-line')).toBe('');
    } finally {
      mutations.disconnect();
      vi.useRealTimers();
    }
  });

  it('caps a narrow pane at one line and a wider one at two, and moves with the pin line', () => {
    const handle = createRef<ScrollPinnedPromptsHandle>();
    mount({}, prompts, handle);
    expect(viewport.style.getPropertyValue('--tb-chat-pin-lines')).toBe('2');
    expect(viewport.style.getPropertyValue('--tb-chat-pin-line')).toBe('10px');
    paneWidth = 540;
    root.style.setProperty('--tb-chat-floating-prompt-top', '34px');
    act(() => handle.current!.remeasure());
    expect(viewport.style.getPropertyValue('--tb-chat-pin-lines')).toBe('1');
    expect(viewport.style.getPropertyValue('--tb-chat-pin-line')).toBe('34px');
    expect(handle.current!.settledBottom('A')).toBe(34 + 51.5);
    paneWidth = 541;
    act(() => handle.current!.remeasure());
    expect(viewport.style.getPropertyValue('--tb-chat-pin-lines')).toBe('2');
  });

  it('shows text only: each photo is an [image] placeholder, and one arriving later is added', async () => {
    const photo = () => {
      const figure = document.createElement('figure');
      figure.className = 'tb-chat-image-attachment';
      return figure;
    };
    rows.get('A')!.append(photo(), photo());
    rows.get('B')!.append(photo());
    mount({}, prompts.map(prompt => prompt.scrollKey === 'A' ? { ...prompt, text: 'Two photos' }
      : prompt.scrollKey === 'B' ? { ...prompt, text: '' } : prompt));
    scrollTo(500);
    const text = (key: string) => cardFor(key)!.querySelector<HTMLElement>('.tb-chat-pinned-summary-text')!;
    expect(text('A').textContent).toBe('Two photos [image] [image]');
    expect(text('A').querySelectorAll('.tb-chat-pinned-image-placeholder')).toHaveLength(2);
    expect(text('B').textContent).toBe('[image]');
    expect(cardFor('A')!.querySelector('img')).toBeNull();
    rows.get('A')!.append(photo());
    await act(async () => { await Promise.resolve(); });
    expect(text('A').textContent).toBe('Two photos [image] [image] [image]');
  });

  it('jumps to the original and dismisses from the card\'s own buttons', () => {
    const onJump = vi.fn();
    const onDismiss = vi.fn();
    mount({ onJump, onDismiss });
    scrollTo(500);
    const card = cardFor('A')!;
    const jump = card.querySelector<HTMLButtonElement>('.tb-chat-pinned-jump')!;
    expect(jump.getAttribute('aria-controls')).toBe('target-A');
    fireEvent.click(jump);
    expect(onJump).toHaveBeenCalledWith(prompts[0]);
    fireEvent.click(card.querySelector('.tb-chat-pinned-dismiss')!);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole('button', { name: 'Jump to user prompt' }).length).toBeGreaterThan(0);
  });

  it('moves a card to its prompt\'s new row when the row is replaced, already seen', () => {
    const view = mount();
    scrollTo(500);
    expect(seen('A')).toBe(true);
    const old = rows.get('A')!;
    const replacement = addRow('A');
    old.replaceWith(replacement);
    view.rerender(<ScrollPinnedPrompts prompts={[...prompts]} viewport={viewportRef}
      getRow={getRow} onJump={() => {}} onDismiss={() => {}} />);
    expect(old.querySelector('.tb-chat-pinned-rail')).toBeNull();
    const card = cardFor('A')!;
    expect(replacement.contains(card)).toBe(true);
    expect(card.hasAttribute('data-pinned')).toBe(true);
    expect(replacement.hasAttribute('data-pinned-prompt')).toBe(true);
    // The row that went away is left as it was found.
    expect(old.hasAttribute('data-pinned-prompt')).toBe(false);
    expect(old.style.getPropertyValue('--tb-chat-pin-ease')).toBe('');
  });

  it('leaves nothing behind when it goes away', () => {
    const view = mount();
    scrollTo(500);
    expect(document.querySelectorAll('.tb-chat-pinned-rail').length).toBeGreaterThan(0);
    view.unmount();
    expect(document.querySelectorAll('.tb-chat-pinned-rail').length).toBe(0);
    expect(viewport.getAttribute('style') ?? '').not.toContain('--tb-chat-pin');
    expect(viewport.hasAttribute('data-pinned-prompts')).toBe(false);
    for (const row of rows.values()) {
      expect(row.children.length).toBe(1);
      expect(row.getAttribute('style') ?? '').toBe('');
      expect(row.hasAttribute('data-pinned-prompt')).toBe(false);
    }
  });
});

describe('pinned prompt styles', () => {
  const css = readFileSync(resolve(import.meta.dirname, '../src/style.css'), 'utf8');
  const rule = (selector: string) => {
    const start = css.indexOf(`\n${selector} {`);
    expect(start).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf('}', start));
  };

  it('puts the line cap on the card\'s own text, so nothing pinned can be taller', () => {
    const text = rule('.tb-chat-pinned-summary-text');
    expect(text).toContain('-webkit-line-clamp: var(--tb-chat-pin-lines, 2)');
    expect(text).toContain('max-height: calc(var(--tb-chat-pin-lines, 2) * 1lh)');
    expect(text).toContain('overflow: hidden');
  });

  it('leaves placement to the browser: a sticky box under the row\'s content, with nothing animated', () => {
    const card = rule('.tb-chat-pinned-card');
    expect(card).toContain('position: sticky');
    expect(card).toContain('top: calc(var(--tb-chat-pin-line, 10px) - var(--tb-chat-viewport-padding-top, 0px))');
    expect(card).not.toMatch(/transition|animation|visibility/);
    expect(css.slice(css.lastIndexOf('\n.tb-chat-pinned-rail {'))).toMatch(/^\n\.tb-chat-pinned-rail \{[^}]*z-index: -1;/);
    expect(rule('.tb-chat-bubble:has(> .tb-chat-pinned-rail)')).toContain('transition: none');
    const source = readFileSync(resolve(import.meta.dirname, '../src/ScrollPinnedPrompts.tsx'), 'utf8');
    // Script writes one number per prompt and nothing that places, clips or animates.
    expect(source).not.toMatch(/\.animate\(|ScrollTimeline|cloneNode|clip-path|style\.(transform|top|left|height)\s*=/);
  });

  it('animates resize entry and exit in opposite directions', () => {
    expect(rule('.tb-chat-viewport[data-pin-resize] .tb-chat-pinned-card')).toContain('transition: opacity');
    expect(rule('.tb-chat-viewport[data-pin-resize="exit"] .tb-chat-pinned-card')).toContain('opacity: 0');
    expect(css).toContain('.tb-chat-viewport[data-pin-resize="enter"] .tb-chat-pinned-card { opacity: 0; }');
  });

  it('locks the top edge with one fixed cut of the transcript, and rounds it with layers the browser holds', () => {
    // A static shape on the scroller: it takes the pin line and nothing that changes with the scroll.
    expect(css).toContain('\n  .tb-chat-viewport[data-pinned-prompts] { clip-path: inset(var(--tb-chat-pin-line, 0px) 0 0 0); }');
    // The cut never reaches the first row: the transcript's top padding is at least the pin line.
    expect(rule('.tb-chat-viewport')).toContain('--tb-chat-viewport-padding-top: calc(max(clamp(1rem, 3.5vw, 2rem), ' +
      'var(--tb-chat-safe-area-top), var(--tb-chat-pin-line, 0px)) + var(--tb-chat-anchor-space, 0px));');
    // The row keeps its surface and border colour as values and paints neither, nor its shadow.
    const row = rule('.tb-chat-bubble:has(> .tb-chat-pinned-rail)');
    expect(row).toContain('background-size: 0 0');
    expect(row).toContain('border-image: linear-gradient(transparent, transparent) 1');
    expect(row).toContain('box-shadow: none');
    // Its surface: a face held at the pin line like the box, inside a clip that is the row's own box.
    const clip = rule('.tb-chat-pinned-surface');
    expect(clip).toContain('overflow: clip');
    expect(clip).toContain('background: inherit');
    const held = rule('.tb-chat-pinned-outline > div > div');
    expect(held).toContain('position: sticky');
    expect(held).toContain('top: calc(var(--tb-chat-pin-line, 10px) - var(--tb-chat-viewport-padding-top, 0px))');
    expect(rule('.tb-chat-pinned-surface > div > div')).toContain('background-size: auto');
    // Its border and shadow: held the same way above the bottom corners, in the row's own place at them.
    const outline = rule('.tb-chat-pinned-outline > div > div,\n.tb-chat-pinned-outline-end > div');
    expect(outline).toContain('border-color: inherit');
    expect(outline).toContain('box-shadow: var(--tb-chat-pinned-shadow,');
    // The corners are cut out, not covered: nothing here paints the page's colour.
    const section = css.slice(css.indexOf('/* Scroll-pinned prompts'), css.indexOf('\n.tb-chat-scroll-latest {'));
    expect(section.length).toBeGreaterThan(2000);
    expect(section).not.toContain('var(--tb-chat-background)');
    // No rule moves a row, and none clips one.
    expect(css).not.toMatch(/\.tb-chat-bubble[^{]*pinned[^{]*\{[^}]*(clip-path|transform|translate)/);
  });

  it('draws the whole look from one number: the prompt\'s content fades out, then its summary fades in', () => {
    // First half of the ease for the one, second half for the other: never both at once.
    expect(rule('.tb-chat-bubble:has(> .tb-chat-pinned-rail) > :not(.tb-chat-pinned-rail)'))
      .toContain('opacity: clamp(0, calc(1 - 2 * var(--tb-chat-pin-ease, 0)), 1)');
    expect(rule('.tb-chat-pinned-summary-text')).toContain('opacity: clamp(0, calc(2 * var(--tb-chat-pin-ease, 0) - 1), 1)');
    for (let ease = 0; ease <= 1; ease += .05) {
      const content = Math.min(1, Math.max(0, 1 - 2 * ease));
      const summary = Math.min(1, Math.max(0, 2 * ease - 1));
      expect(content * summary).toBe(0);
    }
    // The box takes the bubble's surface only once it is pinned, and the prompt's own surface
    // goes in the same step; the prompt is never taken out of the page.
    const pinned = rule('.tb-chat-pinned-card[data-pinned]');
    expect(pinned).toContain('var(--tb-chat-human-surface)');
    expect(pinned).toContain('var(--tb-chat-pinned-prompt-height, 100%)');
    const pinnedRow = rule('.tb-chat-bubble[data-pinned-prompt]:has(> .tb-chat-pinned-rail)');
    expect(pinnedRow).toContain('background: transparent');
    expect(pinnedRow).toContain('--tb-chat-pinned-shadow: none');
    expect(css).not.toContain('data-pinned-original');
    expect(css).not.toMatch(/\.tb-chat-bubble[^{]*pinned[^{]*\{[^}]*(display: none|visibility: hidden)/);
  });
});
