import { openAttachmentPreview } from './MessageAttachments';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import {
  effectiveSummaryHeight, pinnedPromptBreakpoints, pinnedPromptFrameAt, pinnedPromptKeyframes,
  type PinnedPromptGeometry, type PinnedPromptOptions,
} from './pinnedPromptLayout';

/**
 * Pinned user prompts driven directly by the scroll position (wi_181ae343, behind the
 * CHAT_SCROLL_PINNED_PROMPTS flag).
 *
 * Each pinned prompt is drawn in a layer over the transcript at the original bubble's
 * own position and width. Where it is drawn comes from `pinnedPromptLayout`. Where the
 * browser has scroll timelines, every per-frame change (position, height, inner offset,
 * fade, and hiding an original with media) is a scroll-driven animation of transform,
 * opacity or filter, so the browser applies it in step with its own scrolling and no script
 * runs per frame. Elsewhere a scroll listener writes the same values. Script only reacts to
 * layout changes and to a prompt starting or stopping being pinned (which slots exist, which
 * are interactive, and which originals without media are hidden; see `animate`).
 *
 * Whether the copy itself is seen follows the model's pin state directly: its
 * `data-pinned`, styled in style.css, the same state that makes it pressable. It is not a
 * scroll-driven animation. WebKit runs scroll-driven opacity on its compositor and could
 * leave the copy unpainted during wheel scrolling, and a discrete property animated over
 * this range could switch a hair before the pin point, showing the copy and its dismiss
 * button while the original still owns the pin line.
 */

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
   * Where, in scrollport coordinates, this prompt's natural bottom sits when it has just
   * shrunk to its summary height: everything after it starts below the pinned copy there.
   * Undefined when the prompt is not laid out.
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

/** Scroll distance over which the full text fades into the summary. */
const FADE_DISTANCE = 48;
/** Space between a pushed prompt and the prompt pushing it. */
const PUSH_GAP = 8;
/** Marks an original bubble hidden while its copy is pinned (scroll-listener path only). */
const HIDDEN_ORIGINAL = 'data-pinned-original';
/** How far past the pin point the copy takes over from the original. */
const PIN_HANDOVER = 0.01;
/** The scroll range every pinned-prompt animation spans, far beyond any real conversation. */
const ANIMATION_RANGE = 1e7;
// Match Chat's compact layout cutoff, but use the transcript's usable pane width.
const NARROW_SUMMARY_WIDTH = 540;

interface Measured extends PinnedPromptGeometry {
  readonly identity: string;
  readonly scrollKey: string;
  readonly left: number;
  readonly width: number;
}

interface Layout {
  readonly prompts: readonly Measured[];
  readonly byIdentity: ReadonlyMap<string, number>;
  readonly options: PinnedPromptOptions;
  /** The scroller's largest scrollTop when measured. */
  readonly maxScroll: number;
}

/**
 * The scroll position the rules use: within 0..max. WebKit reports positions past either
 * end while the surface rubber-bands; the content is not further along than its end.
 */
function clampScroll(scrollTop: number, maxScroll: number): number {
  return Math.min(Math.max(0, scrollTop), Math.max(0, maxScroll));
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

/**
 * Where an element inside the scroller starts, in scroll-content coordinates, read from
 * layout. The element's position relative to the transcript content is the difference of
 * two on-screen rects, so scrolling, rubber-band overscroll, a keyboard's page scroll and
 * the like cancel out; the content's own place in the scroller is its offset from the
 * scroller's padding edge (offsetTop), which scrolling never changes.
 */
function contentTop(elementTop: number, contentScreenTop: number, contentOffset: number): number {
  return elementTop - contentScreenTop + contentOffset;
}

interface SlotElements {
  slot?: HTMLDivElement;
  body?: HTMLDivElement;
  full?: HTMLDivElement;
  summary?: HTMLDivElement;
  photos?: HTMLDivElement;
  /** The original row the full layer was copied from. */
  copiedFrom?: HTMLElement;
  copyObserver?: MutationObserver;
  animations?: Animation[];
  animationKey?: string;
  /** The row the scroll-driven animations were made for. */
  animatedRow?: HTMLElement;
  /** Whether that row holds media, so its original is hidden by animation, not by pin state. */
  animatedRowHasMedia?: boolean;
  /** The original currently hidden by attribute. */
  hiddenRow?: HTMLElement;
  pinned?: boolean;
}

/** Content whose layout can depend on being painted (see `animate`). */
const MEDIA = 'img, video, picture, canvas, iframe, .tb-chat-image-attachments, .tb-chat-attachments';

type TimelineConstructor = new (options: { source: Element; axis: 'block' }) => AnimationTimeline;

function scrollTimelineConstructor(): TimelineConstructor | undefined {
  const candidate = (globalThis as { ScrollTimeline?: TimelineConstructor }).ScrollTimeline;
  return typeof candidate === 'function' && typeof Element !== 'undefined' &&
    typeof Element.prototype.animate === 'function' ? candidate : undefined;
}

function promptPhotos(row: HTMLElement) {
  return Array.from(row.querySelectorAll<HTMLElement>('.tb-chat-image-attachment'));
}

function photoTrigger(photo: HTMLElement | undefined) {
  return photo?.querySelector<HTMLButtonElement>('.tb-chat-image-preview-trigger');
}

function syncPhotoStrip(row: HTMLElement, strip: HTMLElement) {
  const photos = promptPhotos(row);
  strip.hidden = photos.length === 0;
  const thumbnails = photos.map(photo => {
    const trigger = photoTrigger(photo);
    const image = trigger?.querySelector('img');
    return { trigger, image, label: trigger?.getAttribute('aria-label') ??
      photo.querySelector('[aria-label]')?.getAttribute('aria-label') ?? 'Photo' };
  });
  let changed = false;
  thumbnails.forEach(({ trigger, image, label }, index) => {
    const child = strip.children[index];
    // Keep a ready sibling's button connected while another photo loads. It may
    // be the focus return target for a preview that is currently open.
    if (child?.getAttribute('aria-label') === label &&
      child.querySelector('img')?.getAttribute('src') === image?.getAttribute('src')) return;
    let replacement: HTMLElement;
    if (trigger && image) {
      const thumbnail = document.createElement('button');
      thumbnail.type = 'button';
      thumbnail.setAttribute('aria-haspopup', 'dialog');
      thumbnail.append(image.cloneNode(false));
      thumbnail.addEventListener('click', () => {
        const original = photoTrigger(promptPhotos(row)[index]);
        if (original) openAttachmentPreview(original, thumbnail);
      });
      replacement = thumbnail;
    } else {
      replacement = document.createElement('span');
      replacement.setAttribute('role', 'img');
      replacement.textContent = 'Photo';
    }
    replacement.setAttribute('aria-label', label);
    if (child) child.replaceWith(replacement);
    else strip.append(replacement);
    changed = true;
  });
  while (strip.children.length > thumbnails.length) {
    strip.lastElementChild?.remove();
    changed = true;
  }
  return changed;
}

function copyBubble(row: HTMLElement): HTMLElement {
  const copy = row.cloneNode(true) as HTMLElement;
  copy.removeAttribute('id');
  for (const element of copy.querySelectorAll('[id]')) element.removeAttribute('id');
  copy.removeAttribute('data-scroll-key');
  copy.removeAttribute('data-record-key');
  copy.removeAttribute('aria-label');
  // A pinned original carries the attribute that hides it; the copy is made again whenever
  // the original changes, including while it is pinned, and must never inherit that.
  copy.removeAttribute(HIDDEN_ORIGINAL);
  copy.classList.add('tb-chat-pinned-copy');
  return copy;
}

export const ScrollPinnedPrompts = forwardRef<ScrollPinnedPromptsHandle, Props>(function ScrollPinnedPrompts(
  { prompts, viewport, getRow, onJump, onDismiss }, ref) {
  const layer = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const layout = useRef<Layout>({ prompts: [], byIdentity: new Map(), options: { pinLine: 0, fadeDistance: FADE_DISTANCE, pushGap: PUSH_GAP }, maxScroll: 0 });
  const slots = useRef(new Map<string, SlotElements>());
  const timeline = useRef<AnimationTimeline | null | undefined>(undefined);
  const [mounted, setMounted] = useState<readonly string[]>([]);
  const mountedKey = useRef('');
  const scheduleRefresh = useRef<() => void>(() => {});
  const summaries = useRef(new WeakMap<HTMLElement, { key: string; summaryHeight: number; minimum: number }>());
  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;
  const promptsByIdentity = useRef(new Map<string, ScrollPinnedPrompt>());
  const promptsRef = useRef(prompts);
  if (promptsRef.current !== prompts || promptsByIdentity.current.size !== prompts.length) {
    promptsRef.current = prompts;
    promptsByIdentity.current = new Map(prompts.map(prompt => [prompt.identity, prompt]));
  }

  const scrollTimeline = useCallback((): AnimationTimeline | null => {
    const box = viewport.current;
    if (timeline.current !== undefined) return timeline.current;
    const Timeline = scrollTimelineConstructor();
    try {
      timeline.current = Timeline && box ? new Timeline({ source: box, axis: 'block' }) : null;
    } catch {
      timeline.current = null;
    }
    return timeline.current;
  }, [viewport]);

  /**
   * Which prompts need a slot: those pinned now, the next two to arrive, and the one just
   * pushed off above, so a copy is ready before it is needed whichever way the reader scrolls.
   */
  const wantedSlots = useCallback((scrollTop: number, extra = 0): string[] => {
    const { prompts: measured, options } = layout.current;
    let low = 0;
    let high = measured.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (pinnedPromptBreakpoints(measured, middle, options).pin < scrollTop) low = middle + 1;
      else high = middle;
    }
    const wanted: string[] = [];
    let index = low - 1;
    for (; index >= 0 && pinnedPromptFrameAt(scrollTop, measured, index, options); index--) {
      wanted.unshift(measured[index].identity);
    }
    for (let above = 0; above <= extra && index - above >= 0; above++) wanted.unshift(measured[index - above].identity);
    for (let index = low; index < Math.min(measured.length, low + 2 + extra); index++) wanted.push(measured[index].identity);
    return wanted;
  }, []);

  /**
   * Reads layout. Runs on layout changes only, never per scroll frame. Every prompt's box
   * is read (one layout pass; the boxes place the pin points), but style, summary and
   * running-animation checks run only for the prompts near the pin line.
   */
  const measureLayout = useCallback(() => {
    const box = viewport.current;
    const overlay = layer.current;
    const root = overlay?.parentElement;
    if (!box || !overlay || !root) return;
    const rootBounds = root.getBoundingClientRect();
    const boxBounds = box.getBoundingClientRect();
    const portTop = boxBounds.top + box.clientTop;
    const portLeft = boxBounds.left + box.clientLeft;
    overlay.style.top = `${portTop - rootBounds.top}px`;
    overlay.style.left = `${portLeft - rootBounds.left}px`;
    const paneWidth = box.clientWidth;
    const summaryLines = paneWidth <= NARROW_SUMMARY_WIDTH ? 1 : 2;
    overlay.style.width = `${paneWidth}px`;
    overlay.style.setProperty('--tb-chat-pinned-summary-lines', String(summaryLines));
    overlay.style.height = `${box.clientHeight}px`;
    const pinFromRoot = Number.parseFloat(root.style.getPropertyValue('--tb-chat-floating-prompt-top')) || 10;
    // The scrollport's top relative to the root does not change with scrolling.
    const pinLine = pinFromRoot - (portTop - rootBounds.top);
    const maxScroll = Math.max(0, box.scrollHeight - box.clientHeight);
    const scrollTop = clampScroll(box.scrollTop, maxScroll);
    const content = box.firstElementChild as HTMLElement | null;
    const contentOffset = content && content.offsetParent === box ? content.offsetTop : 0;
    // Read once per measure: every row's position is taken against this same snapshot.
    const contentScreenTop = content?.getBoundingClientRect().top ?? 0;
    const measured: Measured[] = [];
    const rowsByIndex: HTMLElement[] = [];
    // A prompt pins only at its summary height, so a summary not yet measured must never be
    // taken as the full height: that would pin it with every line. Until it is measured near
    // the pin line, it is taken as the capped summary of a text prompt at this pane width.
    let capEstimate: number | undefined;
    for (const prompt of promptsRef.current) {
      const row = getRow(prompt.scrollKey);
      if (!row) continue;
      const bounds = row.getBoundingClientRect();
      if (!Number.isFinite(bounds.top) || bounds.height <= 0) continue;
      // Prompts are in transcript order; a row that is not laid out yet must not break it.
      // Read from layout so the moment of measuring (a stretch past the end, the keyboard
      // moving the page, an arrival slide) cannot shift a prompt's recorded place.
      const top = (content && content.contains(row) ? contentTop(bounds.top, contentScreenTop, contentOffset)
        : bounds.top - portTop + scrollTop) - ownSlide(row);
      if (measured.length && top < measured[measured.length - 1].top) break;
      rowsByIndex.push(row);
      const known = summaries.current.get(row)?.summaryHeight;
      if (known === undefined && capEstimate === undefined) capEstimate = capFor(row, bounds.width, summaryLines);
      measured.push({ identity: prompt.identity, scrollKey: prompt.scrollKey, top, height: bounds.height,
        summaryHeight: Math.min(bounds.height, known ?? capEstimate ?? bounds.height),
        left: bounds.left - portLeft, width: bounds.width });
    }
    const previousOptions = layout.current.options;
    layout.current = { prompts: measured, byIdentity: new Map(measured.map((prompt, index) => [prompt.identity, index])),
      options: { pinLine, fadeDistance: FADE_DISTANCE, pushGap: PUSH_GAP,
        minSummaryHeight: previousOptions.minSummaryHeight ?? 0 }, maxScroll };
    const near = new Set(wantedSlots(scrollTop, 1));
    const ownAnimations = new Set([...slots.current.values()].flatMap(slot => slot.animations ?? []));
    let minSummaryHeight = 0;
    measured.forEach((prompt, index) => {
      if (!near.has(prompt.identity)) return;
      const row = rowsByIndex[index];
      const text = promptsByIdentity.current.get(prompt.identity)?.text ?? '';
      const summary = summaryFor(row, prompt.width, text, summaryLines);
      if (summary) {
        if (!minSummaryHeight) minSummaryHeight = summary.minimum;
        measured[index] = { ...prompt, summaryHeight: summary.summaryHeight };
      }
      for (const animation of row.getAnimations?.() ?? []) {
        // An arrival slide moves the row while it plays; measure again once it settles.
        if (animation.playState === 'running' && !ownAnimations.has(animation)) {
          void animation.finished.then(() => scheduleRefresh.current(), () => {});
        }
      }
    });
    layout.current = { ...layout.current, options: { ...layout.current.options, minSummaryHeight } };
  }, [getRow, viewport]);

  /** The capped summary height of a text prompt shaped like `row`: `lines` lines plus padding. */
  const capFor = useCallback((row: HTMLElement, width: number, lines: number): number | undefined => {
    const probe = measure.current;
    if (!probe) return undefined;
    const style = getComputedStyle(row);
    probe.style.width = `${width}px`;
    probe.style.padding = `${style.paddingTop} ${style.paddingRight} ${style.paddingBottom} ${style.paddingLeft}`;
    // More lines than the cap: the clamp in style.css limits them to the cap.
    (probe.firstElementChild as HTMLElement).textContent = Array.from({ length: lines + 1 }, () => 'M').join('\n');
    (probe.lastElementChild as HTMLElement).hidden = true;
    return probe.getBoundingClientRect().height;
  }, []);

  /** Measure the smaller, clamped text and any photo strip at the bubble's own width. */
  const summaryFor = useCallback((row: HTMLElement, width: number, text: string, lines: number) => {
    const probe = measure.current;
    const style = getComputedStyle(row);
    const padding = `${style.paddingTop} ${style.paddingRight} ${style.paddingBottom} ${style.paddingLeft}`;
    const photos = promptPhotos(row).length;
    const key = `${lines}\u0000${photos}\u0000${width}\u0000${padding}\u0000${style.fontSize}\u0000${text}`;
    const cached = summaries.current.get(row);
    if (cached?.key === key) return cached;
    if (!probe) return undefined;
    probe.style.width = `${width}px`;
    probe.style.padding = padding;
    const probeText = probe.firstElementChild as HTMLElement;
    probeText.textContent = text;
    (probe.lastElementChild as HTMLElement).hidden = photos === 0;
    const summaryStyle = getComputedStyle(probeText);
    const lineHeight = Number.parseFloat(summaryStyle.lineHeight) ||
      (Number.parseFloat(summaryStyle.fontSize) || 0) * 1.5;
    const entry = { key, summaryHeight: probe.getBoundingClientRect().height,
      minimum: lineHeight + (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0) };
    summaries.current.set(row, entry);
    return entry;
  }, []);

  // Where the original is hidden by an attribute (styled in style.css), it is never by inline
  // style, so Chat's own row styles and animations are left alone. That is every original
  // without scroll timelines, and originals without media with them (see `animate`).
  const releaseRow = (slot: SlotElements) => {
    slot.hiddenRow?.removeAttribute(HIDDEN_ORIGINAL);
    slot.hiddenRow = undefined;
  };

  const cancelAnimations = (slot: SlotElements) => {
    for (const animation of slot.animations ?? []) animation.cancel();
    slot.animations = undefined;
    slot.animationKey = undefined;
    slot.animatedRow = undefined;
  };

  /** Writes the frame for the current scroll position. Used where scroll timelines are missing. */
  const writeFrame = useCallback((identity: string, slot: SlotElements, scrollTop: number) => {
    const { prompts: measured, byIdentity, options } = layout.current;
    const index = byIdentity.get(identity);
    const frame = index === undefined ? undefined : pinnedPromptFrameAt(scrollTop, measured, index, options);
    const row = index === undefined ? undefined : getRow(promptsByIdentity.current.get(identity)?.scrollKey ?? '');
    if (!slot.slot || !slot.body || !slot.full || !slot.summary) return;
    if (!frame || !row) {
      releaseRow(slot);
      return;
    }
    slot.slot.style.transform = `translateY(${frame.top}px)`;
    slot.body.style.transform = `translateY(${frame.innerOffset}px)`;
    slot.full.style.opacity = String(1 - frame.fade);
    slot.summary.style.opacity = String(frame.fade);
    if (slot.hiddenRow !== row) {
      releaseRow(slot);
      row.setAttribute(HIDDEN_ORIGINAL, '');
      slot.hiddenRow = row;
    }
  }, [getRow]);

  /** Hands the frames to the browser as scroll-driven keyframes. */
  const animate = useCallback((identity: string, slot: SlotElements, source: AnimationTimeline) => {
    const { prompts: measured, byIdentity, options } = layout.current;
    const index = byIdentity.get(identity);
    const row = index === undefined ? undefined : getRow(promptsByIdentity.current.get(identity)?.scrollKey ?? '');
    if (index === undefined || !row || !slot.slot || !slot.body || !slot.full || !slot.summary) {
      cancelAnimations(slot);
      return;
    }
    const keyframes = pinnedPromptKeyframes(measured, index, options);
    const latest = !Number.isFinite(pinnedPromptBreakpoints(measured, index, options).gone);
    const media = !!row.querySelector(MEDIA);
    const key = JSON.stringify([keyframes, latest, measured[index].left, measured[index].width, media]);
    if (slot.animationKey === key && slot.animatedRow === row && slot.animations?.length) return;
    cancelAnimations(slot);
    // Every animation spans the same range, from the top of the scroll range to far beyond any
    // real scroll position, with explicit holds before the prompt pins and after it has gone.
    // WebKit applies a scroll-driven animation's last keyframe whenever the timeline is at its
    // end (the reader at the very bottom), even after the animation's own range and with no
    // fill; with this range the timeline never reaches any animation's end.
    const offset = (scrollTop: number) => Math.min(1, Math.max(0, scrollTop / ANIMATION_RANGE));
    const first = keyframes[0];
    const last = keyframes.at(-1)!;
    type Values = { top: number; innerOffset: number; fade: number; shown: boolean };
    const stops: Array<{ at: number; values: Values }> = [];
    const away = (frame: typeof first.frame): Values => ({ top: frame.top, innerOffset: 0, fade: 0, shown: false });
    if (first.scrollTop > 0) stops.push({ at: 0, values: away(first.frame) }, { at: first.scrollTop, values: away(first.frame) });
    // At exactly the pin point the prompt is still in its natural place (as the model says),
    // so the copy takes over a hair after it.
    for (const [i, stop] of keyframes.entries()) {
      const handover = Math.min(stop.scrollTop + PIN_HANDOVER, keyframes[1]?.scrollTop ?? Infinity);
      stops.push({ at: i === 0 ? handover : stop.scrollTop, values: { ...stop.frame, shown: true } });
    }
    if (!latest) stops.push({ at: last.scrollTop, values: away(last.frame) });
    stops.push({ at: ANIMATION_RANGE, values: latest ? { ...last.frame, shown: true } : away(last.frame) });
    const timing = { timeline: source, rangeStart: '0px', rangeEnd: `${ANIMATION_RANGE}px` } as KeyframeAnimationOptions;
    const frames = <T extends Keyframe>(make: (values: Values) => T) =>
      stops.map(stop => ({ offset: offset(stop.at), ...make(stop.values) }));
    slot.animations = [
      // Position only. Whether the copy is seen follows its pin state (see the top of this file).
      // Interpolate the absolute position on the same layout timeline as the next
      // prompt. WebKit can paint a stale compositor transform during push-off,
      // even while the computed transform has advanced with the scroll position.
      slot.slot.animate(frames(values => ({ top: `${values.top}px` })), timing),
      slot.body.animate(frames(values => ({ transform: `translateY(${values.innerOffset}px)` })), timing),
      slot.full.animate(frames(values => ({ opacity: 1 - values.fade })), timing),
      slot.summary.animate(frames(values => ({ opacity: values.fade })), timing),
    ];
    // The original stays in the transcript for layout and screen readers, unseen while its copy
    // is shown. A filter, not opacity: Chat animates the row's own opacity (its arrival fade),
    // and the two must not replace each other; filter opacity multiplies with it instead.
    //
    // Without media, the original is hidden by the same pin state that shows the copy (in
    // onScroll), so the two change in the same frame. A scroll-driven filter runs on WebKit's
    // compositor and lands as soon as the compositor scrolls, a frame or two before the copy
    // appears, which blanked the prompt on large wheel steps across the pin line.
    //
    // With media, it stays a scroll-driven animation. Hidden by style before it has ever been
    // painted, WebKit lays out a photo original narrower (its bubble shrinks to fit content the
    // photo has not yet contributed), and the transcript would shift when it unpinned.
    if (media) slot.animations.push(row.animate(frames(values => ({ filter: values.shown ? 'opacity(0)' : 'opacity(1)' })), timing));
    slot.animationKey = key;
    slot.animatedRow = row;
    slot.animatedRowHasMedia = media;
  }, [getRow]);

  /** Copies the original bubble into the slot, and again whenever the original changes. */
  const syncCopy = useCallback((identity: string, slot: SlotElements) => {
    const prompt = promptsByIdentity.current.get(identity);
    const row = prompt ? getRow(prompt.scrollKey) : undefined;
    if (!slot.full || !row) return;
    // Always the latest measurement: a copy made later (by the observer below) must use the
    // bubble's current width, not the width when the observer was set up.
    const current = () => layout.current.prompts[layout.current.byIdentity.get(identity) ?? -1];
    const measured = current();
    const place = () => {
      if (!slot.slot || !measured) return;
      slot.slot.style.left = `${measured.left}px`;
      slot.slot.style.width = `${measured.width}px`;
      slot.slot.style.height = `${measured.height}px`;
      const style = getComputedStyle(row);
      slot.slot.style.setProperty('--tb-chat-pinned-radius-top-left', style.borderTopLeftRadius);
      slot.slot.style.setProperty('--tb-chat-pinned-radius-top-right', style.borderTopRightRadius);
      slot.slot.style.setProperty('--tb-chat-pinned-radius-bottom-left', style.borderBottomLeftRadius);
      slot.slot.style.setProperty('--tb-chat-pinned-radius-bottom-right', style.borderBottomRightRadius);
      if (slot.summary) {
        slot.summary.style.top = `${measured.height - measured.summaryHeight}px`;
        slot.summary.style.height = `${measured.summaryHeight}px`;
        slot.summary.style.padding = `${style.paddingTop} ${style.paddingRight} ${style.paddingBottom} ${style.paddingLeft}`;
      }
      // An existing copy follows a width change too, so it wraps as the stream does.
      const copied = slot.full?.firstElementChild as HTMLElement | null | undefined;
      if (copied) copied.style.width = `${measured.width}px`;
    };
    place();
    if (slot.copiedFrom === row) return;
    slot.copyObserver?.disconnect();
    const copy = () => {
      const bubble = copyBubble(row);
      bubble.style.width = `${current()?.width ?? row.getBoundingClientRect().width}px`;
      slot.full!.replaceChildren(bubble);
      if (slot.photos && syncPhotoStrip(row, slot.photos)) scheduleRefresh.current();
    };
    copy();
    slot.copiedFrom = row;
    if (typeof MutationObserver !== 'undefined') {
      slot.copyObserver = new MutationObserver(copy);
      slot.copyObserver.observe(row, { subtree: true, childList: true, characterData: true, attributes: true,
        // 'style' carries the prompt clamp's height, which changes when the bubble is resized.
        attributeFilter: ['class', 'style', 'data-send-state', 'data-message-state', 'src', 'data-expanded', 'data-clamped'] });
    }
  }, [getRow]);

  /** Applies the current layout to every slot. */
  const render = useCallback(() => {
    const box = viewport.current;
    if (!box) return;
    const source = scrollTimeline();
    const scrollTop = clampScroll(box.scrollTop, layout.current.maxScroll);
    for (const [identity, slot] of slots.current) {
      syncCopy(identity, slot);
      if (source) animate(identity, slot, source);
      else writeFrame(identity, slot, scrollTop);
    }
  }, [animate, scrollTimeline, syncCopy, viewport, writeFrame]);

  /** Runs on scroll: cheap arithmetic, DOM writes only when a prompt starts or stops being pinned. */
  const onScroll = useCallback(() => {
    const box = viewport.current;
    if (!box) return;
    const scrollTop = clampScroll(box.scrollTop, layout.current.maxScroll);
    const wanted = wantedSlots(scrollTop);
    const key = wanted.join('\u0000');
    if (key !== mountedKey.current) {
      mountedKey.current = key;
      setMounted(wanted);
    }
    const { prompts: measured, byIdentity, options } = layout.current;
    const source = timeline.current;
    for (const [identity, slot] of slots.current) {
      const index = byIdentity.get(identity);
      const frame = index === undefined ? undefined : pinnedPromptFrameAt(scrollTop, measured, index, options);
      const pinned = frame !== undefined;
      const photoStripInactive = !frame || frame.fade < .5;
      if (slot.photos && !slot.photos.hidden && slot.photos.hasAttribute('inert') !== photoStripInactive) {
        slot.photos.toggleAttribute('inert', photoStripInactive);
      }
      if (!source) writeFrame(identity, slot, scrollTop);
      else {
        const byPinState = pinned && slot.animatedRow && slot.animatedRowHasMedia === false ? slot.animatedRow : undefined;
        if (slot.hiddenRow !== byPinState) {
          releaseRow(slot);
          byPinState?.setAttribute(HIDDEN_ORIGINAL, '');
          slot.hiddenRow = byPinState;
        }
      }
      if (slot.pinned === pinned || !slot.slot) continue;
      slot.pinned = pinned;
      // Only a pinned copy can be pressed or read; otherwise the original is in view.
      slot.slot.toggleAttribute('data-pinned', pinned);
      slot.slot.toggleAttribute('inert', !pinned);
      if (pinned) slot.slot.removeAttribute('aria-hidden');
      else slot.slot.setAttribute('aria-hidden', 'true');
    }
  }, [viewport, wantedSlots, writeFrame]);

  const refresh = useCallback(() => {
    measureLayout();
    render();
    onScroll();
  }, [measureLayout, onScroll, render]);

  useImperativeHandle(ref, () => ({
    remeasure: refresh,
    settledBottom: (scrollKey: string) => {
      if (!layout.current.prompts.some(prompt => prompt.scrollKey === scrollKey)) measureLayout();
      const { prompts: measured, options } = layout.current;
      const prompt = measured.find(candidate => candidate.scrollKey === scrollKey);
      return prompt ? Math.min(options.pinLine, prompt.top) + effectiveSummaryHeight(prompt, options.minSummaryHeight)
        : undefined;
    },
  }), [measureLayout, refresh]);

  useLayoutEffect(() => {
    refresh();
  }, [refresh, prompts]);

  // Newly mounted slots need their summaries, copy and animations before the next paint.
  useLayoutEffect(() => {
    refresh();
  }, [mounted, refresh]);

  // The copy lets touches through so the transcript scrolls under the finger. A tap that
  // lands inside a pinned copy's visible bubble means "take me to the original".
  const onTranscriptClick = useCallback((event: MouseEvent) => {
    const box = viewport.current;
    if (!box || event.defaultPrevented || event.button !== 0) return;
    const bounds = box.getBoundingClientRect();
    const x = event.clientX - bounds.left - box.clientLeft;
    const y = event.clientY - bounds.top - box.clientTop;
    const { prompts: measured, options } = layout.current;
    for (const identity of mountedKey.current ? mountedKey.current.split('\u0000') : []) {
      const index = layout.current.byIdentity.get(identity);
      const frame = index === undefined ? undefined : pinnedPromptFrameAt(clampScroll(box.scrollTop, layout.current.maxScroll), measured, index, options);
      const prompt = promptsByIdentity.current.get(identity);
      if (!frame || !prompt || index === undefined) continue;
      const { left, width } = measured[index];
      if (x < left || x > left + width || y < frame.top || y > frame.top + frame.height) continue;
      event.preventDefault();
      event.stopPropagation();
      // Keep the layer transparent to pointer input so wheels and touch pans
      // scroll natively. Only a completed click needs to be routed to the copy.
      const hit = (button: HTMLButtonElement | null | undefined) => {
        const rect = button?.getBoundingClientRect();
        return rect && rect.width > 0 && rect.height > 0 &&
          event.clientX >= rect.left && event.clientX <= rect.right &&
          event.clientY >= rect.top && event.clientY <= rect.bottom;
      };
      const slot = slots.current.get(identity);
      if (frame.fade >= .5) {
        const thumbnail = slot?.photos && Array.from(slot.photos.querySelectorAll('button')).find(hit);
        if (thumbnail) {
          thumbnail.click();
          return;
        }
      } else if (slot?.copiedFrom && slot.full) {
        const photoIndex = promptPhotos(slot.full).findIndex(photo => hit(photoTrigger(photo)));
        const original = photoTrigger(promptPhotos(slot.copiedFrom)[photoIndex]);
        const jump = slot.slot?.querySelector<HTMLButtonElement>('.tb-chat-pinned-jump');
        if (original && jump) {
          openAttachmentPreview(original, jump);
          return;
        }
      }
      onJumpRef.current(prompt);
      return;
    }
  }, [viewport]);

  useEffect(() => {
    const box = viewport.current;
    if (!box) return;
    box.addEventListener('scroll', onScroll, { passive: true });
    const document = box.ownerDocument;
    // WebKit can emit a click after selecting text. Only a primary press that
    // stayed within tap slop may be routed to the pinned overlay.
    let press: { id: number; x: number; y: number; slop: number; dragged: boolean } | undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (event.isPrimary === false) return;
      press = event.button === 0 && event.target instanceof Node && box.contains(event.target)
        ? { id: event.pointerId, x: event.clientX, y: event.clientY,
          slop: event.pointerType === 'touch' ? 8 : 4, dragged: false }
        : undefined;
    };
    const onPointerMove = (event: PointerEvent) => {
      if (press && press.id === event.pointerId &&
        Math.hypot(event.clientX - press.x, event.clientY - press.y) > press.slop) press.dragged = true;
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (press?.id === event.pointerId) press = undefined;
    };
    const onClick = (event: MouseEvent) => {
      const gesture = press;
      press = undefined;
      if (event.detail === 0 || !gesture || gesture.dragged ||
        Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > gesture.slop) return;
      onTranscriptClick(event);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointermove', onPointerMove, true);
    document.addEventListener('pointercancel', onPointerCancel, true);
    box.addEventListener('click', onClick, true);
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; refresh(); });
    };
    scheduleRefresh.current = schedule;
    // A transcript resize (a streaming reply, an image loading) is measured in the same frame,
    // before it is drawn: waiting a frame left a pinned copy's geometry, and so its push-off
    // point, one layout behind while content kept changing.
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      refresh();
    });
    observer?.observe(box);
    if (box.firstElementChild) observer?.observe(box.firstElementChild);
    window.addEventListener('resize', schedule);
    void document.fonts?.ready.then(schedule);
    return () => {
      box.removeEventListener('scroll', onScroll);
      box.removeEventListener('click', onClick, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointermove', onPointerMove, true);
      document.removeEventListener('pointercancel', onPointerCancel, true);
      observer?.disconnect();
      window.removeEventListener('resize', schedule);
      if (frame) cancelAnimationFrame(frame);
      scheduleRefresh.current = () => {};
    };
  }, [onScroll, onTranscriptClick, refresh, viewport]);

  useEffect(() => () => {
    for (const slot of slots.current.values()) {
      cancelAnimations(slot);
      releaseRow(slot);
      slot.copyObserver?.disconnect();
    }
    slots.current.clear();
  }, []);

  // Ref callbacks are kept per slot part so React does not detach and reattach them on every render.
  const slotRefs = useRef(new Map<string, (element: HTMLDivElement | null) => void>());
  const slotRef = (identity: string, part: 'slot' | 'body' | 'full' | 'summary' | 'photos') => {
    const cacheKey = `${part}\u0000${identity}`;
    let callback = slotRefs.current.get(cacheKey);
    if (!callback) slotRefs.current.set(cacheKey, callback = attachSlotPart(identity, part));
    return callback;
  };
  const attachSlotPart = (identity: string, part: 'slot' | 'body' | 'full' | 'summary' | 'photos') => (element: HTMLDivElement | null) => {
    let slot = slots.current.get(identity);
    if (!slot) {
      if (!element) return;
      slots.current.set(identity, slot = {});
    }
    if (element) {
      slot[part] = element;
      return;
    }
    if (part === 'slot') {
      cancelAnimations(slot);
      releaseRow(slot);
      slot.copyObserver?.disconnect();
      slots.current.delete(identity);
      for (const name of ['slot', 'body', 'full', 'summary', 'photos']) slotRefs.current.delete(`${name}\u0000${identity}`);
    } else {
      slot[part] = undefined;
    }
  };

  return <div ref={layer} className="tb-chat-pinned-layer">
    <div ref={measure} className="tb-chat-pinned-summary tb-chat-pinned-summary-measure" aria-hidden="true">
      <div className="tb-chat-pinned-summary-text" />
      <div className="tb-chat-pinned-photos" hidden />
    </div>
    {mounted.map(identity => {
      const prompt = promptsByIdentity.current.get(identity);
      if (!prompt) return null;
      return <div key={identity} ref={slotRef(identity, 'slot')} className="tb-chat-pinned-slot"
        data-prompt-identity={identity} aria-hidden="true" inert>
        <div className="tb-chat-pinned-window">
          <div ref={slotRef(identity, 'body')} className="tb-chat-pinned-body">
            <div ref={slotRef(identity, 'full')} className="tb-chat-pinned-full" aria-hidden="true" inert />
            <div ref={slotRef(identity, 'summary')} className="tb-chat-pinned-summary">
              <div className="tb-chat-pinned-summary-text" aria-hidden="true" inert>{prompt.text}</div>
              <div ref={slotRef(identity, 'photos')} className="tb-chat-pinned-photos" hidden inert />
            </div>
            <button type="button" className="tb-chat-pinned-jump" aria-label="Jump to user prompt"
              aria-controls={prompt.targetId} onClick={() => onJump(prompt)} />
          </div>
        </div>
        <button type="button" className="tb-chat-pinned-dismiss" aria-label="Dismiss user prompt preview"
          onClick={onDismiss}>×</button>
      </div>;
    })}
  </div>;
});
