/**
 * Where a pinned user prompt is drawn, as a pure function of the scroll position.
 *
 * The rules (wi_181ae343, with Mike's cap: a pinned prompt is never taller than its
 * summary, at most two lines, one on a narrow pane):
 * 1. A prompt scrolls normally until it pins.
 * 2. A prompt no taller than its summary pins when its top reaches the pin line.
 * 3. A taller prompt keeps scrolling normally, its top lines leaving the view, until only
 *    its summary's height of it remains below the pin line. It pins there, at its summary
 *    height, showing exactly what was in view, so nothing moves at the handoff.
 * 4. Then its full text fades into the summary. A pinned prompt is at its summary height
 *    in every frame: being pinned and being capped are the same state.
 * 5. Width never changes (nothing here describes width).
 * 6. The next prompt pushes a pinned prompt up and off, exactly with the scroll.
 * 7. Scrolling back is the mirror image.
 * 8. However the surface scrolls, or jumps, the prompt is in the state these rules give
 *    for the position.
 *
 * Rules 7 and 8 hold because every output depends only on the scroll position and the
 * geometry, never on the direction or history of scrolling.
 *
 * Coordinates: a prompt's `top` is its natural top in scroll-content coordinates, so its
 * natural top inside the scrollport is `top - scrollTop`. Frame values are in scrollport
 * coordinates (0 is the scrollport's top edge).
 */

export interface PinnedPromptGeometry {
  /** Natural top of the bubble in scroll-content coordinates. */
  readonly top: number;
  /** Full natural height of the bubble. */
  readonly height: number;
  /**
   * Height of the bubble showing its summary (one to three lines plus padding).
   * Values above `height` are treated as `height`: such a prompt is already at
   * pinned size.
   */
  readonly summaryHeight: number;
}

export interface PinnedPromptOptions {
  /** The pin line, in scrollport coordinates. */
  readonly pinLine: number;
  /** Scroll distance over which the full text fades into the summary. */
  readonly fadeDistance: number;
  /**
   * Space kept between a pinned prompt's bottom and the next prompt's top while the
   * next prompt pushes it. Never more than the natural space between them.
   */
  readonly pushGap: number;
  /**
   * The smallest a summary may be: one line plus padding (rule 4). A measured summary
   * below this is raised to it, but never above the prompt's own height.
   */
  readonly minSummaryHeight?: number;
}

export type PinnedPromptPhase =
  /** At summary height; the full text is fading into the summary. */
  | 'fading'
  /** At summary height and showing the summary (or a short prompt at its own height). */
  | 'pinned'
  /** Being pushed up by the next prompt. */
  | 'pushed';

export interface PinnedPromptFrame {
  /** Index of the prompt in the list passed in. */
  readonly index: number;
  readonly phase: PinnedPromptPhase;
  /** Top of the visible bubble, in scrollport coordinates. */
  readonly top: number;
  /** Height of the visible bubble. */
  readonly height: number;
  /**
   * Position of the full text's top relative to the visible bubble's top. Zero or
   * negative: the text above the bubble's top edge is clipped away.
   */
  readonly innerOffset: number;
  /** 0 shows the full text, 1 shows the summary. */
  readonly fade: number;
}

/** Scroll positions where a prompt's frame changes from one straight-line segment to the next. */
export interface PinnedPromptBreakpoints {
  /** At and before this scroll position the prompt is in its natural place. */
  readonly pin: number;
  /**
   * Where the prompt reaches its summary height. It pins only here, so this always equals
   * `pin`; kept so callers that place things below a settled prompt keep one name for it.
   */
  readonly shrinkEnd: number;
  /** The fade is complete here. Equal to `shrinkEnd` when there is nothing to fade. */
  readonly fadeEnd: number;
  /** The next prompt starts pushing here; Infinity when there is no next prompt. */
  readonly pushStart: number;
  /** From here on the prompt is entirely above the scrollport; Infinity when there is no next prompt. */
  readonly gone: number;
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * A prompt can pin only when its geometry is a real, laid-out box: a finite top and a
 * finite height above zero. Any other prompt stays in its natural place and is skipped
 * when looking for the prompt that pushes the one before it.
 */
export function isPinnablePrompt(prompt: PinnedPromptGeometry | undefined): prompt is PinnedPromptGeometry {
  return !!prompt && Number.isFinite(prompt.top) && Number.isFinite(prompt.height) && prompt.height > 0;
}

/**
 * The summary height actually used: the measured summary, raised to the minimum (one
 * line plus padding) and never more than the prompt's own height.
 */
export function effectiveSummaryHeight(prompt: PinnedPromptGeometry, minimum = 0): number {
  const height = Math.max(0, finiteOr(prompt.height, 0));
  const floor = clamp(finiteOr(minimum, 0), 0, height);
  return clamp(finiteOr(prompt.summaryHeight, height), floor, height);
}

/** Options with every value finite and not negative (the pin line may be any finite value). */
function sane(options: PinnedPromptOptions): Required<PinnedPromptOptions> {
  return {
    pinLine: finiteOr(options.pinLine, 0),
    fadeDistance: Math.max(0, finiteOr(options.fadeDistance, 0)),
    pushGap: Math.max(0, finiteOr(options.pushGap, 0)),
    minSummaryHeight: Math.max(0, finiteOr(options.minSummaryHeight ?? 0, 0)),
  };
}

function nextPinnable(prompts: readonly PinnedPromptGeometry[], index: number): PinnedPromptGeometry | undefined {
  for (let next = index + 1; next < prompts.length; next++) if (isPinnablePrompt(prompts[next])) return prompts[next];
  return undefined;
}

/**
 * The pin line this prompt uses. A prompt whose natural top is already above the pin
 * line at scroll position 0 pins at its natural top instead, so nothing is ever drawn
 * below its natural place.
 */
function promptPinLine(prompt: PinnedPromptGeometry, options: Required<PinnedPromptOptions>): number {
  return Math.min(options.pinLine, prompt.top);
}

function pushGapBefore(prompt: PinnedPromptGeometry, next: PinnedPromptGeometry, options: Required<PinnedPromptOptions>): number {
  const naturalGap = next.top - (prompt.top + prompt.height);
  return clamp(Math.min(options.pushGap, naturalGap), 0, options.pushGap);
}

const neverPins: PinnedPromptBreakpoints = { pin: Infinity, shrinkEnd: Infinity, fadeEnd: Infinity, pushStart: Infinity, gone: Infinity };

export function pinnedPromptBreakpoints(prompts: readonly PinnedPromptGeometry[], index: number,
  rawOptions: PinnedPromptOptions): PinnedPromptBreakpoints {
  const prompt = prompts[index];
  if (!isPinnablePrompt(prompt)) return neverPins;
  const options = sane(rawOptions);
  const height = prompt.height;
  const summary = effectiveSummaryHeight(prompt, options.minSummaryHeight);
  const line = promptPinLine(prompt, options);
  // Pinned only once no more than the summary's height of it is left below the pin line.
  const pin = prompt.top - line + (height - summary);
  const shrinkEnd = pin;
  const fadeEnd = height > summary ? shrinkEnd + options.fadeDistance : shrinkEnd;
  const next = nextPinnable(prompts, index);
  if (!next) return { pin, shrinkEnd, fadeEnd, pushStart: Infinity, gone: Infinity };
  const gap = pushGapBefore(prompt, next, options);
  // Pushing starts when the next prompt's top, less the gap, reaches the pinned bottom.
  // Before shrinking ends the bottom is the natural bottom, which is never closer than
  // the natural gap, so pushing can only start once the prompt is at summary height.
  const pushStart = Math.max(shrinkEnd, next.top - gap - line - summary);
  // Once pushed, the bottom is the next prompt's top less the gap; it is gone at 0.
  const gone = Math.max(pushStart, next.top - gap);
  return { pin, shrinkEnd, fadeEnd, pushStart, gone };
}

type FrameValues = Omit<PinnedPromptFrame, 'phase' | 'index'>;

/** The frame values at `scrollTop`, without checking whether the prompt is pinned there. */
function frameValues(scrollTop: number, prompts: readonly PinnedPromptGeometry[], index: number,
  options: Required<PinnedPromptOptions>, points: PinnedPromptBreakpoints): FrameValues {
  const prompt = prompts[index];
  const height = prompt.height;
  const summary = effectiveSummaryHeight(prompt, options.minSummaryHeight);
  const line = promptPinLine(prompt, options);
  // Pinned means capped: the visible bubble is the summary's height in every frame.
  const visibleHeight = summary;
  const next = nextPinnable(prompts, index);
  const top = next
    ? Math.min(line, next.top - scrollTop - pushGapBefore(prompt, next, options) - visibleHeight)
    : line;
  // A prompt no taller than its summary shows the same text either way: nothing to fade.
  const fade = height <= summary ? 0
    : points.fadeEnd > points.shrinkEnd
      ? clamp((scrollTop - points.shrinkEnd) / (points.fadeEnd - points.shrinkEnd), 0, 1)
      : scrollTop >= points.shrinkEnd ? 1 : 0;
  return { top, height: visibleHeight, innerOffset: visibleHeight - height, fade };
}

/**
 * The prompt's frame at `scrollTop`, or undefined while it is in its natural place or
 * after it has been pushed entirely above the scrollport.
 */
export function pinnedPromptFrameAt(scrollTop: number, prompts: readonly PinnedPromptGeometry[], index: number,
  rawOptions: PinnedPromptOptions): PinnedPromptFrame | undefined {
  const prompt = prompts[index];
  if (!isPinnablePrompt(prompt) || !Number.isFinite(scrollTop)) return undefined;
  const options = sane(rawOptions);
  const points = pinnedPromptBreakpoints(prompts, index, options);
  if (scrollTop <= points.pin || scrollTop >= points.gone) return undefined;
  const values = frameValues(scrollTop, prompts, index, options, points);
  const phase: PinnedPromptPhase = values.top < promptPinLine(prompt, options) ? 'pushed'
    : values.fade > 0 && values.fade < 1 ? 'fading' : 'pinned';
  return { index, phase, ...values };
}

/**
 * Every prompt drawn away from its natural place at `scrollTop`, oldest first. At most
 * one of them is at the pin line; any others are being pushed off above it.
 */
export function pinnedPromptFrames(scrollTop: number, prompts: readonly PinnedPromptGeometry[],
  options: PinnedPromptOptions): PinnedPromptFrame[] {
  if (!Number.isFinite(scrollTop) || prompts.length === 0) return [];
  // Prompts are in transcript order, so the pin positions of those that can pin only
  // increase. Find the last one that has started pinning, then walk back over any still
  // being pushed off.
  const pinnable: number[] = [];
  for (let index = 0; index < prompts.length; index++) if (isPinnablePrompt(prompts[index])) pinnable.push(index);
  let low = 0;
  let high = pinnable.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (pinnedPromptBreakpoints(prompts, pinnable[middle], options).pin < scrollTop) low = middle + 1;
    else high = middle;
  }
  const frames: PinnedPromptFrame[] = [];
  for (let position = low - 1; position >= 0; position--) {
    const frame = pinnedPromptFrameAt(scrollTop, prompts, pinnable[position], options);
    if (!frame) break;
    frames.unshift(frame);
  }
  return frames;
}

/**
 * The frame values at each breakpoint, in scroll order. Between two consecutive entries
 * every value changes linearly with the scroll position, so interpolating them
 * reproduces `pinnedPromptFrameAt` exactly. A renderer can hand these to the browser as
 * scroll-driven keyframes. The first entry is the natural place (where the prompt starts
 * pinning) and the last is where it leaves the scrollport; infinite breakpoints are
 * omitted, so for the latest prompt the last entry holds from then on.
 */
export function pinnedPromptKeyframes(prompts: readonly PinnedPromptGeometry[], index: number,
  rawOptions: PinnedPromptOptions): Array<{ readonly scrollTop: number; readonly frame: FrameValues }> {
  if (!isPinnablePrompt(prompts[index])) return [];
  const options = sane(rawOptions);
  const points = pinnedPromptBreakpoints(prompts, index, options);
  const positions = [...new Set([points.pin, points.shrinkEnd, points.fadeEnd, points.pushStart, points.gone]
    .filter(Number.isFinite))].sort((a, b) => a - b);
  return positions.map(scrollTop => ({ scrollTop, frame: frameValues(scrollTop, prompts, index, options, points) }));
}
