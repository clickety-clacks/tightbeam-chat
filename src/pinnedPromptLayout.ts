/**
 * The pinned-prompt model (wi_181ae343, redesigned on wi_df0d8962).
 *
 * What the reader sees: a prompt reaching the top shrinks, its text scrolling with it; over
 * its last stretch its text gives way to its summary; it stops as the summary; and the next
 * prompt pushes it off.
 *
 * Every prompt has one summary box: its text in smaller type, clamped to the line cap (two
 * lines, one on a narrow pane). The box is the only thing that ever stops at the pin line,
 * and it cannot be taller than the cap. The prompt itself is never copied: it only scrolls,
 * and shrinking is simply the prompt leaving over the transcript's top edge. With the held
 * edge switched on, the stylesheet puts that edge at the pin line: one fixed cut for the
 * whole transcript, not something placed per frame, so a shrinking prompt's top edge stays
 * at the pin line and cannot move.
 *
 * The box lives in a rail: a box that starts at the prompt's top and ends just above the
 * next prompt (at the end of the conversation for the latest prompt). Inside its rail the
 * summary box is `position: sticky` at the pin line, so the browser places it, in step with
 * its own scrolling:
 *
 *   natural = promptTop - scroll
 *   boxTop  = natural + clamp(pinLine - natural, 0, railHeight - boxHeight)
 *
 * That one clamp is the whole of positioning. Stopping at the pin line, being pushed off by
 * the next prompt, scrolling back, jumps and overscroll are all the same expression, and
 * the browser evaluates it, not script. `stickyCardTop` below states it only so tests can
 * check the model and so a browser can be checked against it.
 *
 * Script derives one number per prompt from where the browser has put things, `pinEase`:
 * 0 while the prompt shows its own text, rising to 1 over the last stretch of its shrink.
 * The stylesheet turns it into two opacities, one after the other: the prompt's own content
 * fades out over the first half and the summary's text fades in over the second, so the two
 * are never drawn over each other. At 1 the prompt has come to rest as its summary, and that
 * is what pinned means: `isPinned` is `pinEase === 1`, one condition, not two states that
 * must agree. A late answer from script costs a frame of a slightly stale fade; it cannot
 * misplace anything.
 */

/** A box's top and bottom edges in one shared coordinate space (any one, consistently). */
export interface Edges {
  readonly top: number;
  readonly bottom: number;
}

/** Space kept between a pushed summary box and the prompt pushing it. */
export const PUSH_GAP = 8;
/** Scroll distance over which a prompt's text eases into its summary, ending as it stops. */
export const EASE_DISTANCE = 48;
/** Movement under this is not the browser holding the box: it is rounding. */
const HELD = .5;
/**
 * The ease completes this far early. Follow-scroll parks a prompt's bottom exactly on its
 * summary box's bottom, and browsers round scroll positions.
 */
const SETTLE_SLACK = 1.5;

/**
 * How far a prompt's text has eased into its summary: 0 while the prompt shows its own text,
 * 1 once it has come to rest as the summary. It rises over the last `EASE_DISTANCE` of the
 * prompt's shrink (less for a prompt that has less than that to shrink), and only while the
 * browser is holding the summary box below the prompt's own top.
 */
export function pinEase(prompt: Edges, box: Edges): number {
  if (!(box.top - prompt.top > HELD)) return 0;
  // What is left of the prompt below the box's top, beyond what the box will cover.
  const excess = prompt.bottom - box.bottom - SETTLE_SLACK;
  const span = easeSpan(prompt.bottom - prompt.top, box.bottom - box.top);
  return Math.min(1, Math.max(0, 1 - excess / span));
}

/**
 * The scroll distance a prompt eases over. A prompt with less than the ease distance to
 * shrink eases over what it has, from the moment the browser takes hold of its box, so the
 * ease never starts part-way.
 */
export function easeSpan(promptHeight: number, boxHeight: number): number {
  return Math.min(EASE_DISTANCE, Math.max(1, promptHeight - boxHeight - SETTLE_SLACK - HELD));
}

/**
 * The same ease, as the stylesheet's scroll timeline states it: where, below the scrollport's
 * top, the prompt's bottom is when the ease completes (the pin line, plus the held box's
 * height, plus the slack), and how far before that it starts. The browser evaluates the
 * timeline in step with its own scrolling, so the look cannot lag the scroll position the way
 * a value written by script after a scroll event can.
 */
export function easeTimeline(pinLine: number, promptHeight: number, boxHeight: number,
  railHeight: number): { settle: number; span: number } | undefined {
  // A rail with no room to hold its box past the prompt's top never holds it: no ease at all.
  if (!(railHeight - boxHeight > HELD)) return undefined;
  // A prompt no taller than its box eases over the one pixel after the browser takes hold of
  // it (its top crossing the pin line), never before, whatever its bottom has reached.
  return { settle: Math.min(pinLine + boxHeight + SETTLE_SLACK, pinLine - HELD - 1 + promptHeight), span: easeSpan(promptHeight, boxHeight) };
}

/**
 * The ease the stylesheet's timeline gives a prompt whose bottom is at `promptBottom` below
 * the scrollport's top: progress through the last `span` of scrolling before the bottom
 * reaches `settle`. For tests: the browser evaluates it.
 */
export function timelineEase(promptBottom: number, timeline: { settle: number; span: number } | undefined): number {
  if (!timeline) return 0;
  return Math.min(1, Math.max(0, 1 - (promptBottom - timeline.settle) / timeline.span));
}

/** Pinned: the box has stopped as the summary. The same condition as a completed ease. */
export function isPinned(prompt: Edges, box: Edges): boolean {
  return pinEase(prompt, box) === 1;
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
