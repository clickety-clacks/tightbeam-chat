/**
 * The pinned-prompt model (wi_181ae343, redesigned on wi_df0d8962).
 *
 * Every prompt has one compact card: its text in smaller type, clamped to the line cap (two
 * lines, one on a narrow pane). The card is the only thing that is ever pinned, and it cannot
 * be taller than the cap, so "pinned" and "capped" are one state, not two that must agree.
 * The original bubble is never pinned and never copied: it only scrolls.
 *
 * The card lives in a rail: a box that starts at the prompt's top and ends just above the
 * next prompt (at the end of the conversation for the latest prompt). Inside its rail the
 * card is `position: sticky` at the pin line, so the browser places it, in step with its
 * own scrolling:
 *
 *   natural = promptTop - scroll
 *   cardTop = natural + clamp(pinLine - natural, 0, railHeight - cardHeight)
 *
 * That one clamp is the whole of positioning. Staying at the pin line, being pushed off by
 * the next prompt, scrolling back, jumps and overscroll are all the same expression, and
 * the browser evaluates it, not script. `stickyCardTop` below states it only so tests can
 * check the model and so a browser can be checked against it.
 *
 * Script decides one thing, with `isPinned`: whether a card is seen. It is seen exactly
 * when the browser is holding it away from its natural place and it covers everything of
 * its prompt that is still below it. Until then the reader is looking at the prompt itself;
 * from then on the card stands in for it (the stylesheet stops the prompt painting from the
 * same attribute that shows the card). A late answer costs a frame of the original
 * showing; it cannot misplace anything.
 */

/** A box's top and bottom edges in one shared coordinate space (any one, consistently). */
export interface Edges {
  readonly top: number;
  readonly bottom: number;
}

/** Space kept between a pushed card and the prompt pushing it. */
export const PUSH_GAP = 8;
/** Movement under this is not the browser holding the card: it is rounding. */
const HELD = .5;
/**
 * A prompt this far past its card's bottom still counts as covered. Follow-scroll parks a
 * prompt's bottom exactly on its card's bottom, and browsers round scroll positions.
 */
const COVER_SLACK = 1.5;

/**
 * Whether a prompt's card is seen: the browser is holding the card below the prompt's own
 * top (it is at the pin line, or being pushed off), and nothing of the prompt shows below it.
 */
export function isPinned(prompt: Edges, card: Edges): boolean {
  return card.top - prompt.top > HELD && prompt.bottom <= card.bottom + COVER_SLACK;
}

/**
 * How far a prompt's rail runs past the prompt's own bottom: to just above the next
 * prompt, or to the end of the conversation for the latest prompt.
 */
export function railRest(prompt: Edges, next: Edges | undefined, conversationEnd: number): number {
  const end = next ? next.top - PUSH_GAP : conversationEnd;
  return Number.isFinite(end) && Number.isFinite(prompt.bottom) ? Math.max(0, end - prompt.bottom) : 0;
}

/**
 * The prompt whose turn the pin line is in: the last one whose top is at or above the line.
 * -1 before the first prompt. `topOf` is called O(log count) times; tops must not decrease.
 */
export function currentTurn(count: number, topOf: (index: number) => number, line: number): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (topOf(middle) <= line) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/**
 * Which prompts get a card: the current turn, the one just pushed off above it, and the next
 * two to arrive, so a card is laid out before it is needed whichever way the reader scrolls.
 */
export function cardWindow(count: number, current: number): number[] {
  const indexes: number[] = [];
  for (let index = Math.max(0, current - 1); index <= Math.min(count - 1, current + 2); index++) indexes.push(index);
  return indexes;
}

/**
 * Where the browser draws a sticky card, in scrollport coordinates. Reference only: nothing
 * in the product calls this. `promptTop` is in scroll-content coordinates; the rail starts
 * there and is `railHeight` tall.
 */
export function stickyCardTop(scrollTop: number, promptTop: number, railHeight: number, cardHeight: number,
  pinLine: number): number {
  const natural = promptTop - scrollTop;
  return natural + Math.max(0, Math.min(pinLine - natural, railHeight - cardHeight));
}
