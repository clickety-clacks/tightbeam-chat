import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { cardWindow, currentTurn, pinEase, railRest, type Edges } from './pinnedPromptLayout';

/**
 * Pinned user prompts (behind the CHAT_SCROLL_PINNED_PROMPTS flag), on the
 * model in `pinnedPromptLayout`.
 *
 * Each prompt near the pin line gets a summary box: its text in smaller type, clamped to
 * the line cap in style.css. The box is `position: sticky` inside a rail that starts at the
 * prompt's own top and ends just above the next prompt. The browser places the box: at the
 * pin line while its turn is under it, moving off with the turn's end when the next prompt
 * arrives. Nothing here positions anything per scroll frame, and no scroll-driven animation
 * exists, so there is no script or animation timing for the browser's scrolling to disagree
 * with.
 *
 * The rail and box are children of the prompt's own row. Their left edge, width and top
 * are the row's by layout, and a later prompt's row paints over an earlier prompt's box.
 * The prompt is never copied. Its original source is fixed to its transformed row inside
 * a sticky clipping ancestor; the source scrolls with the row while that ancestor holds
 * its rounded cut at the pin line. The summary is outside the source cut. That edge keeps the bubble's
 * round corners because the row's surface, border and shadow are painted by layers in the
 * rail that the browser holds at the pin line, as it holds the box; outside the corners
 * nothing is painted at all. Over its last stretch the prompt's own text fades out and then
 * the summary's text fades in, in the same place; and when it has gone as far as the box,
 * the box takes on the bubble's surface: from there on the box is the pinned prompt.
 *
 * Script does two things. On layout changes it sets how far each rail runs past its row and
 * where the pin line is. On scroll it sets one number per prompt, how far its text has
 * eased into its summary (`pinEase`); the stylesheet does the rest.
 */

/** Keep the original React-owned source in one accessible tree, also when pinned. */
export function PinnedPromptSource({ children, enabled = true }: { children: ReactNode; enabled?: boolean }) {
  if (!enabled) return <>{children}</>;
  return <div className="tb-chat-pinned-source-rail"><div className="tb-chat-pinned-source-cut">
    <div className="tb-chat-pinned-source">{children}</div>
  </div></div>;
}

export interface ScrollPinnedPrompt {
  readonly identity: string;
  /** Plain text of the prompt, shown as its summary. */
  readonly text: string;
  readonly scrollKey: string;
  /** Id of the original bubble, for aria-controls. */
  readonly targetId: string;
}

export interface ScrollPinnedPromptsHandle {
  /** Measure again after something outside the transcript moved the pin line. */
  readonly remeasure: () => void;
  /**
   * Where, in scrollport coordinates, this prompt's natural bottom sits when its card has
   * just taken over: everything after the prompt starts below the card there. Undefined
   * when the prompt is not laid out.
   */
  readonly settledBottom: (scrollKey: string) => number | undefined;
}

interface Props {
  readonly prompts: readonly ScrollPinnedPrompt[];
  readonly viewport: { readonly current: HTMLElement | null };
  readonly getRow: (scrollKey: string) => HTMLElement | undefined;
  readonly onJump: (prompt: ScrollPinnedPrompt) => void;
  readonly onDismiss: () => void;
}

// Match Chat's compact layout cutoff, but use the transcript's usable pane width.
const NARROW_SUMMARY_WIDTH = 540;
const MIN_PINNING_WIDTH = 400;
const RESIZE_FADE_MS = 160;

interface Target {
  readonly identity: string;
  readonly row: HTMLElement;
}

interface Laid {
  readonly prompt: ScrollPinnedPrompt;
  readonly row: HTMLElement;
}

interface CardElements {
  rail?: HTMLDivElement;
  card?: HTMLDivElement;
  text?: HTMLDivElement;
  /** What the text was last filled from. */
  filled?: string;
  /** The prompt's own row, whose look follows the ease. */
  row?: HTMLElement;
  /** The ease last written to the row. */
  ease?: number;
}

/**
 * How far a row's own running animation (Chat's arrival slide) has moved it, so its place in
 * the flow can be measured mid-slide. Rows that are not animating cost one cheap check.
 */
function ownSlide(row: HTMLElement): number {
  const animations = row.getAnimations?.() ?? [];
  if (!animations.some(animation => animation.playState === 'running')) return 0;
  const transform = getComputedStyle(row).transform;
  if (!transform || transform === 'none') return 0;
  try {
    return new DOMMatrixReadOnly(transform).m42;
  } catch {
    return 0;
  }
}

/** A row's edges in its flow place, whatever its arrival slide is doing. */
function flowEdges(row: HTMLElement): Edges {
  const bounds = row.getBoundingClientRect();
  const slide = ownSlide(row);
  return { top: bounds.top - slide, bottom: bounds.bottom - slide };
}

function promptImages(row: HTMLElement): number {
  return row.querySelectorAll('.tb-chat-image-attachment').length;
}

/**
 * A pinned prompt is text only (i5088): each attached photo is an inline '[image]'
 * placeholder after the text, inside the same line cap. A photo-only prompt is '[image]'.
 */
export function fillPinnedSummary(element: HTMLElement, text: string, images: number): void {
  const parts: Node[] = [];
  const trimmed = text.replace(/\s+$/, '');
  if (trimmed) parts.push(document.createTextNode(trimmed));
  for (let image = 0; image < images; image++) {
    if (parts.length) parts.push(document.createTextNode(' '));
    const placeholder = document.createElement('span');
    placeholder.className = 'tb-chat-pinned-image-placeholder';
    placeholder.textContent = '[image]';
    parts.push(placeholder);
  }
  element.replaceChildren(...parts);
}

/** The row's look, as its summary left it, is put back. */
function restoreRow(elements: CardElements): void {
  elements.row?.style.removeProperty('--tb-chat-pin-ease');
  for (const property of ['width', 'height', 'padding', 'rest', 'card-height', 'radius', 'border-block', 'border-inline']) {
    elements.row?.style.removeProperty(`--tb-chat-source-${property}`);
  }
  elements.row?.removeAttribute('data-pinned-prompt');
  elements.row = undefined;
  elements.ease = undefined;
}

/** The box and the rail's layers take the row's own shape: its padding, border widths and corners. */
function shapeCard(card: HTMLElement, rail: HTMLElement, row: HTMLElement): void {
  const style = getComputedStyle(row);
  rail.style.setProperty('--tb-chat-pinned-border-block', style.borderTopWidth || '0px');
  rail.style.setProperty('--tb-chat-pinned-border-inline', style.borderLeftWidth || '0px');
  card.style.padding = `${style.paddingTop} ${style.paddingRight} ${style.paddingBottom} ${style.paddingLeft}`;
  const corners = [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomRightRadius, style.borderBottomLeftRadius];
  if (corners.some(corner => !corner)) return;
  rail.style.setProperty('--tb-chat-pinned-radius', corners.join(' '));
  // A browser tightens every corner of a box too short to hold them all. The box keeps the
  // prompt's top corners whole, as the held surface has them, and gives way at the bottom.
  const [topLeft, topRight, bottomRight, bottomLeft] = corners.map(corner => Number.parseFloat(corner) || 0);
  const height = card.getBoundingClientRect().height;
  const under = (bottom: number, top: number) => Math.max(0, Math.min(bottom, height - top));
  card.style.borderRadius = `${topLeft}px ${topRight}px ${under(bottomRight, topRight)}px ${under(bottomLeft, topLeft)}px`;
}

/** The height a prompt's card will have, for a prompt that has no card yet. */
function measureCardHeight(row: HTMLElement, text: string): number {
  const rail = document.createElement('div');
  rail.className = 'tb-chat-pinned-rail';
  const card = document.createElement('div');
  card.className = 'tb-chat-pinned-card';
  const summary = document.createElement('div');
  summary.className = 'tb-chat-pinned-summary-text';
  fillPinnedSummary(summary, text, promptImages(row));
  card.append(summary);
  rail.append(card);
  row.append(rail);
  shapeCard(card, rail, row);
  const height = card.getBoundingClientRect().height;
  rail.remove();
  return height;
}

function sameTargets(a: readonly Target[], b: readonly Target[]): boolean {
  return a.length === b.length && a.every((target, index) => target.identity === b[index].identity && target.row === b[index].row);
}

export const ScrollPinnedPrompts = forwardRef<ScrollPinnedPromptsHandle, Props>(function ScrollPinnedPrompts(
  { prompts, viewport, getRow, onJump, onDismiss }, ref) {
  /** The prompts that have a card now, each with the row it is mounted in. */
  const [targets, setTargets] = useState<readonly Target[]>([]);
  const targetsRef = useRef(targets);
  const cards = useRef(new Map<string, CardElements>());
  const wasSmall = useRef<boolean | undefined>(undefined);
  const resizeTimer = useRef<number | undefined>(undefined);
  /** The pin line, in scrollport coordinates. */
  const pinLine = useRef(10);
  const promptsRef = useRef(prompts);
  promptsRef.current = prompts;
  /** Prompts that are laid out, in transcript order. Rebuilt on layout changes. */
  const laid = useRef<readonly Laid[]>([]);
  const scheduleMeasure = useRef<() => void>(() => {});
  const sourceObserver = useRef<ResizeObserver | undefined>(undefined);

  /** Layout changes only: the pin line, the line cap, each rail's reach and each card's text. */
  const measure = useCallback(() => {
    const box = viewport.current;
    if (!box) return;
    const root = box.closest<HTMLElement>('.tb-chat') ?? box.parentElement;
    const portTop = box.getBoundingClientRect().top + box.clientTop;
    const pinFromRoot = Number.parseFloat(root?.style.getPropertyValue('--tb-chat-floating-prompt-top') ?? '') || 10;
    // The scrollport's top relative to the root does not change with scrolling. The line is
    // put on a whole pixel of the page, so the prompt's cut and the box share one row.
    const wanted = pinFromRoot - (portTop - (root?.getBoundingClientRect().top ?? portTop));
    pinLine.current = Math.round(portTop + wanted) - portTop;
    const line = `${pinLine.current}px`;
    if (box.style.getPropertyValue('--tb-chat-pin-line') !== line) box.style.setProperty('--tb-chat-pin-line', line);
    // Marks the transcript as one that pins prompts.
    if (!box.hasAttribute('data-pinned-prompts')) box.setAttribute('data-pinned-prompts', '');
    const cap = box.clientWidth <= NARROW_SUMMARY_WIDTH ? '1' : '2';
    if (box.style.getPropertyValue('--tb-chat-pin-lines') !== cap) box.style.setProperty('--tb-chat-pin-lines', cap);

    // Measure sources in their natural flow before fixing them to their row. This runs
    // only on layout changes, never in the scroll handler. It preserves fit-content width
    // and height as text, fonts, attachments or the pane width change.
    for (const prompt of promptsRef.current) {
      const row = getRow(prompt.scrollKey);
      const source = row?.querySelector<HTMLElement>(':scope > .tb-chat-pinned-source-rail .tb-chat-pinned-source');
      if (!row || !source) continue;
      if (row.querySelector(':scope > .tb-chat-pinned-rail')) {
        row.setAttribute('data-pin-measuring', '');
        const bounds = row.getBoundingClientRect();
        const style = getComputedStyle(row);
        row.style.setProperty('--tb-chat-source-width', `${bounds.width}px`);
        row.style.setProperty('--tb-chat-source-height', `${bounds.height}px`);
        row.style.setProperty('--tb-chat-source-padding', `${style.paddingTop} ${style.paddingRight} ${style.paddingBottom} ${style.paddingLeft}`);
        row.style.setProperty('--tb-chat-source-radius', `${style.borderTopLeftRadius} ${style.borderTopRightRadius} 0px 0px`);
        row.style.setProperty('--tb-chat-source-border-block', style.borderTopWidth);
        row.style.setProperty('--tb-chat-source-border-inline', style.borderLeftWidth);
        row.removeAttribute('data-pin-measuring');
      }
      sourceObserver.current?.observe(source);
    }

    // Prompts are in transcript order; a row that is not laid out, or not yet in its place,
    // is left out rather than allowed to break that order.
    const entries: Laid[] = [];
    let previousTop = Number.NEGATIVE_INFINITY;
    for (const prompt of promptsRef.current) {
      const row = getRow(prompt.scrollKey);
      if (!row?.isConnected) continue;
      const bounds = row.getBoundingClientRect();
      if (!Number.isFinite(bounds.top) || !(bounds.height > 0) || bounds.top < previousTop) continue;
      previousTop = bounds.top;
      entries.push({ prompt, row });
    }
    laid.current = entries;
    const end = box.firstElementChild?.getBoundingClientRect().bottom ?? Number.NaN;
    for (const target of targetsRef.current) {
      const elements = cards.current.get(target.identity);
      const index = entries.findIndex(entry => entry.row === target.row);
      if (!elements?.rail || !elements.card || index < 0) continue;
      const next = entries[index + 1]?.row;
      const rest = `${railRest(flowEdges(target.row), next && flowEdges(next), end)}px`;
      if (elements.rail.style.getPropertyValue('--tb-chat-pinned-rest') !== rest) {
        elements.rail.style.setProperty('--tb-chat-pinned-rest', rest);
      }
      shapeCard(elements.card, elements.rail, target.row);
      // The prompt's own height: the pinned box's surface and the outline at the prompt's bottom are sized by it.
      elements.rail.style.setProperty('--tb-chat-pinned-prompt-height', `${target.row.getBoundingClientRect().height}px`);
      if (elements.row !== target.row) {
        restoreRow(elements);
        elements.row = target.row;
      }
      target.row.style.setProperty('--tb-chat-source-rest', rest);
      const text = entries[index].prompt.text;
      const filled = `${promptImages(target.row)}\u0000${text}`;
      if (elements.text && elements.filled !== filled) {
        fillPinnedSummary(elements.text, text, promptImages(target.row));
        elements.filled = filled;
      }
      target.row.style.setProperty('--tb-chat-source-card-height', `${elements.card.getBoundingClientRect().height}px`);
      for (const row of next ? [target.row, next] : [target.row]) {
        for (const animation of row.getAnimations?.() ?? []) {
          // An arrival slide moves the row while it plays; measure again once it settles.
          if (animation.playState === 'running') void animation.finished.then(() => scheduleMeasure.current(), () => {});
        }
      }
    }
  }, [getRow, viewport]);

  /** The prompts that should have a card at this scroll position. Reads only. */
  const wantedTargets = useCallback((): readonly Target[] => {
    const box = viewport.current;
    if (!box) return targetsRef.current;
    const entries = laid.current;
    const line = box.getBoundingClientRect().top + box.clientTop + pinLine.current;
    const current = currentTurn(entries.length, index => entries[index].row.getBoundingClientRect().top, line);
    const wanted = cardWindow(entries.length, current).map(index => ({ identity: entries[index].prompt.identity, row: entries[index].row }));
    return sameTargets(targetsRef.current, wanted) ? targetsRef.current : wanted;
  }, [viewport]);

  /**
   * How each prompt looks. The browser has already put every box where it belongs; this only
   * reads where, and writes how far each prompt's text has eased into its summary.
   */
  const showPinned = useCallback(() => {
    for (const target of targetsRef.current) {
      const elements = cards.current.get(target.identity);
      const card = elements?.card;
      if (!elements || !card || elements.row !== target.row) continue;
      const prompt = target.row.getBoundingClientRect();
      const box = card.getBoundingClientRect();
      const ease = Math.round(pinEase(prompt, box) * 1000) / 1000;
      if (elements.ease === ease) continue;
      if (ease > 0) target.row.style.setProperty('--tb-chat-pin-ease', String(ease));
      else target.row.style.removeProperty('--tb-chat-pin-ease');
      // Pinned: the box has stopped as the summary, and takes the bubble's surface.
      if ((elements.ease === 1) !== (ease === 1)) {
        card.toggleAttribute('data-pinned', ease === 1);
        target.row.toggleAttribute('data-pinned-prompt', ease === 1);
      }
      elements.ease = ease;
    }
  }, []);

  const refresh = useCallback((): void => {
    const box = viewport.current;
    if (!box) return;
    const small = box.clientWidth < MIN_PINNING_WIDTH;
    if (small !== wasSmall.current) {
      const resizing = wasSmall.current !== undefined;
      wasSmall.current = small;
      window.clearTimeout(resizeTimer.current);
      delete box.dataset.pinResize;
      const visibleSummary = Array.from(cards.current.values()).some(card => (card.ease ?? 0) > 0);
      if (resizing && (!small || visibleSummary) && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        box.dataset.pinResize = small ? 'exit' : 'enter';
        box.style.setProperty('--tb-chat-pin-resize-duration', `${RESIZE_FADE_MS}ms`);
        resizeTimer.current = window.setTimeout(() => {
          resizeTimer.current = undefined;
          if (!small) {
            delete box.dataset.pinResize;
            box.style.removeProperty('--tb-chat-pin-resize-duration');
          }
          refreshRef.current();
        }, RESIZE_FADE_MS);
      } else {
        box.style.removeProperty('--tb-chat-pin-resize-duration');
      }
    }
    if (small) {
      if (box.dataset.pinResize === 'exit' && resizeTimer.current !== undefined) return;
      laid.current = [];
      if (targetsRef.current.length) {
        targetsRef.current = [];
        setTargets(targetsRef.current);
      }
      // React may defer portal removal. Keep the outgoing card transparent and at
      // its pin line until the layout effect runs after the last rail is detached.
      if (cards.current.size) return;
      delete box.dataset.pinResize;
      box.style.removeProperty('--tb-chat-pin-resize-duration');
      if (box.hasAttribute('data-pinned-prompts')) {
        // The pin line can add top padding. Keep a scrolled transcript at its
        // reading position in this frame, accounting for native scroll anchoring.
        const content = box.scrollTop > 0 ? box.firstElementChild : null;
        const top = content?.getBoundingClientRect().top;
        box.removeAttribute('data-pinned-prompts');
        box.style.removeProperty('--tb-chat-pin-line');
        box.style.removeProperty('--tb-chat-pin-lines');
        if (content && top !== undefined) {
          const shift = content.getBoundingClientRect().top - top;
          if (shift) box.scrollTop += shift;
        }
      }
      return;
    }
    measure();
    const wanted = wantedTargets();
    if (wanted !== targetsRef.current) {
      targetsRef.current = wanted;
      setTargets(wanted);
    }
    showPinned();
  }, [measure, showPinned, viewport, wantedTargets]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useImperativeHandle(ref, () => ({
    remeasure: refresh,
    settledBottom: (scrollKey: string) => {
      const row = getRow(scrollKey);
      if (!viewport.current || viewport.current.clientWidth < MIN_PINNING_WIDTH || !row?.isConnected) return undefined;
      const target = targetsRef.current.find(candidate => candidate.row === row);
      const elements = target && cards.current.get(target.identity);
      if (elements?.card && elements.filled !== undefined) return pinLine.current + elements.card.getBoundingClientRect().height;
      const prompt = promptsRef.current.find(candidate => candidate.scrollKey === scrollKey);
      return prompt ? pinLine.current + measureCardHeight(row, prompt.text) : undefined;
    },
  }), [getRow, refresh, viewport]);

  // After every render: rows may have been added, replaced or resized, and new cards mounted.
  useLayoutEffect(() => {
    refresh();
  });

  useEffect(() => {
    const box = viewport.current;
    if (!box) return;
    const onScroll = () => {
      if (wasSmall.current) return;
      const wanted = wantedTargets();
      if (wanted !== targetsRef.current) {
        targetsRef.current = wanted;
        // Mount the new cards within this scroll frame, so a jump shows its card at once.
        flushSync(() => setTargets(wanted));
      }
      showPinned();
    };
    box.addEventListener('scroll', onScroll, { passive: true });
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; refresh(); });
    };
    scheduleMeasure.current = schedule;
    // A transcript resize (a streaming reply, an image loading) is measured in the same frame,
    // before it is drawn, so a rail never ends short of its turn in a painted frame.
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      refresh();
    });
    sourceObserver.current = observer;
    for (const prompt of promptsRef.current) {
      const source = getRow(prompt.scrollKey)?.querySelector('.tb-chat-pinned-source');
      if (source) observer?.observe(source);
    }
    observer?.observe(box);
    if (box.firstElementChild) observer?.observe(box.firstElementChild);
    window.addEventListener('resize', schedule);
    void box.ownerDocument.fonts?.ready.then(schedule);
    return () => {
      box.removeEventListener('scroll', onScroll);
      observer?.disconnect();
      sourceObserver.current = undefined;
      window.removeEventListener('resize', schedule);
      if (frame) cancelAnimationFrame(frame);
      scheduleMeasure.current = () => {};
    };
  }, [getRow, refresh, showPinned, viewport, wantedTargets]);

  // The pin line and line cap written on the transcript go only when this goes.
  useEffect(() => {
    const box = viewport.current;
    return () => {
      window.clearTimeout(resizeTimer.current);
      wasSmall.current = undefined;
      box?.removeAttribute('data-pin-resize');
      box?.style.removeProperty('--tb-chat-pin-resize-duration');
      box?.style.removeProperty('--tb-chat-pin-line');
      box?.style.removeProperty('--tb-chat-pin-lines');
      box?.removeAttribute('data-pinned-prompts');
    };
    // The transcript element does not change during this component's life.
  }, []);

  // A photo arriving in a row changes its card's text even when the row keeps its size.
  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return;
    const isRail = (node: Node) => node instanceof Element && node.classList.contains('tb-chat-pinned-rail');
    const observer = new MutationObserver(records => {
      const foreign = records.some(record => {
        const owner = record.target instanceof Element ? record.target : record.target.parentElement;
        if (owner?.closest('.tb-chat-pinned-rail')) return false;
        return [...record.addedNodes, ...record.removedNodes].some(node => !isRail(node));
      });
      if (foreign) refreshRef.current();
    });
    for (const target of targets) observer.observe(target.row, { subtree: true, childList: true });
    return () => observer.disconnect();
  }, [targets]);

  // Ref callbacks are kept per card part so React does not detach and reattach them on every render.
  const partRefs = useRef(new Map<string, (element: HTMLDivElement | null) => void>());
  const partRef = (identity: string, part: 'rail' | 'card' | 'text') => {
    const cacheKey = `${part}\u0000${identity}`;
    let callback = partRefs.current.get(cacheKey);
    if (!callback) {
      partRefs.current.set(cacheKey, callback = element => {
        let elements = cards.current.get(identity);
        if (element) {
          if (!elements) cards.current.set(identity, elements = {});
          elements[part] = element;
          return;
        }
        if (!elements) return;
        elements[part] = undefined;
        if (part === 'text') elements.filled = undefined;
        if (part === 'card') restoreRow(elements);
        if (!elements.rail && !elements.card && !elements.text) cards.current.delete(identity);
      });
    }
    return callback;
  };

  const byIdentity = new Map(prompts.map(prompt => [prompt.identity, prompt]));
  return <>{targets.map(target => {
    const prompt = byIdentity.get(target.identity);
    if (!prompt || !target.row.isConnected) return null;
    // Announcements belong to the transcript's messages, not to a prompt's own card.
    return createPortal(<div ref={partRef(target.identity, 'rail')} className="tb-chat-pinned-rail" aria-live="off">
      {/* The row's surface, and over it its border and shadow, held at the pin line by the browser (see style.css). */}
      <div className="tb-chat-pinned-surface" aria-hidden="true"><div><div /></div></div>
      <div className="tb-chat-pinned-outline" aria-hidden="true"><div><div /></div></div>
      <div className="tb-chat-pinned-outline-end" aria-hidden="true"><div /></div>
      <div ref={partRef(target.identity, 'card')} className="tb-chat-pinned-card" data-prompt-identity={target.identity}>
        <div ref={partRef(target.identity, 'text')} className="tb-chat-pinned-summary-text" aria-hidden="true" />
        <button type="button" className="tb-chat-pinned-jump" aria-label="Jump to user prompt"
          aria-controls={prompt.targetId} onClick={() => onJump(prompt)} />
        <button type="button" className="tb-chat-pinned-dismiss" aria-label="Dismiss user prompt preview"
          onClick={onDismiss}>×</button>
      </div>
    </div>, target.row, target.identity);
  })}</>;
});
