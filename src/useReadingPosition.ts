import { useCallback, useLayoutEffect, useRef, useState } from 'react';

// About two lines of conversation text. Measure intent before content grows.
const bottomThreshold = 64;
const bottomTolerance = 1;
const arrivalDuration = 240;
const arrivalEasing = 'cubic-bezier(0.2, 0, 0, 1)';
const arrivalTopInset = 40;
const arrivalVisibleTail = 16;
type Anchor = { key: string; top: number; height: number };
type MessageRow = { key: string; scrollKey: string; role: string; prompt: boolean; isFromReader: boolean };
type ReconciledLayout = {
  readonly contentEnd: number;
  readonly clientHeight: number;
  readonly bottom: number;
  readonly latestControl: boolean;
  readonly onlyLatestControlSpace: boolean;
};
type IncomingMessageArrival = {
  readonly scrollKey: string;
  readonly groupEndScrollKey: string;
  readonly anchorScrollKey?: string;
  readonly answeredPromptScrollKey?: string;
  streaming: boolean;
  locked: boolean;
  mode?: 'bottom' | 'top';
  lockedTarget?: number;
  measuredHeight?: number;
  awaitingReducedMotionTopCommit?: boolean;
};

function easeArrival(progress: number): number {
  // Match cubic-bezier(0.2, 0, 0, 1) for the scroll and row entrance.
  let low = 0;
  let high = 1;
  let parameter = progress;
  for (let i = 0; i < 12; i++) {
    const inverse = 1 - parameter;
    const x = 3 * inverse * inverse * parameter * .2 + parameter * parameter * parameter;
    if (x < progress) low = parameter;
    else high = parameter;
    parameter = (low + high) / 2;
  }
  return 3 * (1 - parameter) * parameter * parameter + parameter * parameter * parameter;
}

export function useReadingPosition(
  ready: boolean,
  revision: unknown,
  shouldKeepInitialSettle: (box: HTMLElement) => boolean = () => false,
  arrivalEligible = false,
  arrivalScope?: string,
  onManualScroll?: () => void,
  arrivalStreaming = false,
  /**
   * With scroll-pinned prompts, where an answered prompt's bottom belongs (scrollport
   * coordinates) so its pinned copy sits above the reply instead of over it.
   */
  pinnedPromptBottom?: (scrollKey: string) => number | undefined,
) {
  const pinnedPromptBottomRef = useRef(pinnedPromptBottom);
  pinnedPromptBottomRef.current = pinnedPromptBottom;
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const initialized = useRef(false);
  const following = useRef(true);
  const animating = useRef(false);
  const target = useRef<number | undefined>(undefined);
  const arrivalStartTime = useRef<number | undefined>(undefined);
  const arrivalStartTop = useRef(0);
  const arrivalFrame = useRef<number | undefined>(undefined);
  const previousTailRow = useRef<HTMLElement | undefined>(undefined);
  const incomingMessageArrival = useRef<IncomingMessageArrival | undefined>(undefined);
  const topAnchoredPrompt = useRef<{ readonly scrollKey: string; readonly bottomOffset: number } | undefined>(undefined);
  const arrivalStreamingRef = useRef(arrivalStreaming);
  const seenArrivalRows = useRef(new Set<string>());
  const knownRowKeys = useRef(new Set<string>());
  const newlyRegisteredRowKeys = useRef(new Set<string>());
  const historyLayoutPending = useRef(false);
  const heldHistoryRows = useRef(new Map<string, { element: HTMLElement; display: string }>());
  const arrivalScopeRef = useRef(arrivalScope);
  const messageRows = useRef<ReadonlyMap<string, MessageRow>>(new Map());
  const knownMessages = useRef(new Set<string>());
  const unseenMessages = useRef(new Map<string, string>());
  const messageBaselineReady = useRef(false);
  const [unseenMessageCount, setUnseenMessageCount] = useState(0);
  const [unseenControlPrimed, setUnseenControlPrimed] = useState(false);
  if (arrivalScopeRef.current !== arrivalScope) {
    seenArrivalRows.current.clear();
    previousTailRow.current = undefined;
    incomingMessageArrival.current = undefined;
    topAnchoredPrompt.current = undefined;
    knownMessages.current.clear();
    knownRowKeys.current.clear();
    newlyRegisteredRowKeys.current.clear();
    for (const held of heldHistoryRows.current.values()) held.element.style.display = held.display;
    heldHistoryRows.current.clear();
    historyLayoutPending.current = false;
    unseenMessages.current.clear();
    messageBaselineReady.current = false;
    arrivalScopeRef.current = arrivalScope;
  }
  const arrivalAnimations = useRef(new Map<HTMLElement, Animation>());
  const arrivalAnimationStarts = useRef(new Map<HTMLElement, number>());
  const arrivalEligibleRef = useRef(arrivalEligible);
  const userScrollIntent = useRef(false);
  const latestControlNavigation = useRef(false);
  const userScrollTimeout = useRef<number | undefined>(undefined);
  const manualScrollReported = useRef(false);
  const wheelStartTop = useRef<number | undefined>(undefined);
  const onManualScrollRef = useRef(onManualScroll);
  onManualScrollRef.current = onManualScroll;
  const lastKnownScrollTop = useRef<number | undefined>(undefined);
  const lastKnownBottom = useRef<number | undefined>(undefined);
  const pendingLayoutRestoreOffsets = useRef<number[]>([]);
  const layoutRestored = useRef(false);
  const reconciledLayout = useRef<ReconciledLayout | undefined>(undefined);
  const heldPositionCount = useRef(0);
  const heldPositionScrollTop = useRef<number | undefined>(undefined);
  const initialSettlePending = useRef(false);
  const shouldKeepInitialSettleRef = useRef(shouldKeepInitialSettle);
  shouldKeepInitialSettleRef.current = shouldKeepInitialSettle;
  const viewportHeight = useRef<number | undefined>(undefined);
  const anchors = useRef<Anchor[]>([]);
  const registeredRows = useRef(new Map<string, HTMLElement>());
  const registerRow = useCallback((key: string, element: HTMLElement | null) => {
    if (element) {
      if (!knownRowKeys.current.has(key)) newlyRegisteredRowKeys.current.add(key);
      knownRowKeys.current.add(key);
      registeredRows.current.set(key, element);
      const held = heldHistoryRows.current.get(key);
      if (held) {
        held.element = element;
        element.style.display = 'none';
      }
    }
    else registeredRows.current.delete(key);
  }, []);
  const getRow = useCallback((key: string) => registeredRows.current.get(key), []);
  const latestReady = useRef(ready);
  const [showLatest, setShowLatest] = useState(false);
  const [hideLatestControl, setHideLatestControl] = useState(false);
  latestReady.current = ready;
  arrivalEligibleRef.current = arrivalEligible;
  arrivalStreamingRef.current = arrivalStreaming;

  const distance = (box: HTMLElement) => Math.max(0, box.scrollHeight - box.clientHeight - box.scrollTop);
  const updateLatestControl = (box: HTMLElement) => {
    const atBottom = distance(box) <= bottomTolerance;
    const followingArrivalGlide = (incomingMessageArrival.current !== undefined || arrivalStartTime.current !== undefined) &&
      following.current && !userScrollIntent.current && !latestControlNavigation.current;
    setShowLatest(!atBottom && !latestControlNavigation.current);
    setHideLatestControl(!atBottom && followingArrivalGlide);
    if (atBottom) {
      latestControlNavigation.current = false;
      setUnseenControlPrimed(false);
      if (document.activeElement?.getAttribute('data-scroll-latest') === 'true') {
        box.focus({ preventScroll: true });
      }
    }
  };
  const unobscuredBounds = (box: HTMLElement, viewportBounds?: Pick<DOMRect, 'top' | 'bottom'>,
    includeTopOverlays = false, ignorePromptPreview = false,
    includeHiddenLatestControl = false): Pick<DOMRect, 'top' | 'bottom'> => {
    const bounds = viewportBounds ?? box.getBoundingClientRect();
    const root = box.parentElement;
    let top = bounds.top;
    if (includeTopOverlays) {
      const topOverlays = root?.querySelectorAll<HTMLElement>(ignorePromptPreview
        ? '.tb-chat-runtime-notice' : '.tb-chat-runtime-notice, .tb-chat-latest-user-prompt');
      for (const overlay of topOverlays ?? []) {
        const overlayBounds = overlay.getBoundingClientRect();
        if (!Number.isFinite(overlayBounds.top) || !Number.isFinite(overlayBounds.bottom) ||
          overlayBounds.bottom <= top || overlayBounds.top >= bounds.bottom ||
          overlayBounds.top >= top + arrivalTopInset + 24) continue;
        // Keep both the prior bubble's prompt-tail strip and the reply's first
        // line below top overlays before placing the reply's top inset.
        top = Math.min(bounds.bottom, Math.max(top, overlayBounds.bottom));
      }
    }
    const button = root?.querySelector<HTMLElement>('.tb-chat-scroll-latest');
    const visibleButton = button && (includeHiddenLatestControl || button.dataset.scrollControlHidden !== 'true')
      ? button : undefined;
    const composer = !visibleButton && !root?.classList.contains('tb-chat-host-composer-hidden')
      ? root?.querySelector<HTMLElement>('.tb-chat-composer') : undefined;
    const occluder = visibleButton ?? composer;
    if (!occluder) return { top, bottom: bounds.bottom };
    const overlay = occluder.getBoundingClientRect();
    if (!Number.isFinite(overlay.top) || !Number.isFinite(overlay.bottom) ||
      overlay.bottom <= top || overlay.top >= bounds.bottom) return { top, bottom: bounds.bottom };
    return { top, bottom: Math.max(top, Math.min(bounds.bottom, overlay.top)) };
  };
  const refreshUnseenMessages = (viewportBounds?: Pick<DOMRect, 'top' | 'bottom'>, measuredRows?: Map<HTMLElement, DOMRect>,
    measureOverlayOnIntersection = false) => {
    const box = viewport.current;
    if (!box || unseenMessages.current.size === 0) return;
    let bounds = viewportBounds ?? unobscuredBounds(box);
    if (!Number.isFinite(bounds.top) || !Number.isFinite(bounds.bottom) || bounds.bottom <= bounds.top) return;
    let overlayMeasured = !measureOverlayOnIntersection;
    for (const [key, scrollKey] of unseenMessages.current) {
      const message = messageRows.current.get(key);
      if (!message || message.isFromReader) {
        unseenMessages.current.delete(key);
        knownMessages.current.add(key);
        continue;
      }
      const row = registeredRows.current.get(scrollKey);
      if (!row) continue;
      const rect = measuredRows?.get(row) ?? row.getBoundingClientRect();
      measuredRows?.set(row, rect);
      if (!Number.isFinite(rect.top) || !Number.isFinite(rect.bottom)) continue;
      if (!overlayMeasured && rect.bottom > bounds.top && rect.top < bounds.bottom) {
        bounds = unobscuredBounds(box, bounds);
        overlayMeasured = true;
      }
      // Seeing any part of a bubble settles it as seen, including a partially
      // visible bubble at the edge of the viewport.
      if (rect.bottom > bounds.top && rect.top < bounds.bottom) {
        unseenMessages.current.delete(key);
        knownMessages.current.add(key);
      }
    }
    setUnseenMessageCount(prior => prior === unseenMessages.current.size ? prior : unseenMessages.current.size);
  };
  const setMessageRows = useCallback((rows: ReadonlyMap<string, MessageRow>) => {
    messageRows.current = rows;
  }, []);
  const addAppendedMessageRows = (appendedScrollKeys: ReadonlySet<string>) => {
    if (!messageBaselineReady.current) {
      for (const row of messageRows.current.values()) knownMessages.current.add(row.key);
      messageBaselineReady.current = true;
      unseenMessages.current.clear();
      setUnseenMessageCount(0);
      setUnseenControlPrimed(false);
      return;
    }
    for (const scrollKey of appendedScrollKeys) {
      const row = messageRows.current.get(scrollKey);
      if (!row || knownMessages.current.has(row.key)) continue;
      knownMessages.current.add(row.key);
      // The reader's principal is shared across clients, so a device change does not make a send unseen.
      if (row.isFromReader) continue;
      // Initial and prepended history never appears after the previous tail.
      // Appended message bubbles stay unseen until they intersect the viewport.
      unseenMessages.current.set(row.key, row.scrollKey);
    }
  };
  const isAtLatest = (box: HTMLElement, scrollTop = box.scrollTop) => {
    const bottom = Math.max(0, box.scrollHeight - box.clientHeight);
    // A short transcript can fit entirely inside the usual following tolerance.
    const threshold = bottom <= bottomThreshold ? bottomTolerance : bottomThreshold;
    return Math.max(0, bottom - scrollTop) <= threshold;
  };
  const viewportResized = (box: HTMLElement) => viewportHeight.current !== undefined && viewportHeight.current !== box.clientHeight;
  const lastArrivalAnchorRow = () => {
    let row = content.current?.lastElementChild ?? null;
    while (row instanceof HTMLElement && (row.dataset.scrollKey === undefined ||
      row.dataset.recordKey?.startsWith('local-'))) row = row.previousElementSibling;
    return row instanceof HTMLElement && row.dataset.scrollKey !== undefined ? row : undefined;
  };
  const incomingMessageTarget = (box: HTMLElement, arrival: IncomingMessageArrival) => {
    const refreshTopAnchor = arrival.locked && arrival.mode === 'top';
    if (arrival.locked && arrival.lockedTarget !== undefined && !refreshTopAnchor) return arrival.lockedTarget;
    const row = registeredRows.current.get(arrival.scrollKey);
    if (!row) return Math.max(0, box.scrollHeight - box.clientHeight);
    const groupEndRow = registeredRows.current.get(arrival.groupEndScrollKey) ?? row;

    // An older prompt preview is hidden as soon as the answered prompt tail
    // becomes visible, so do not reserve its space when placing that tail.
    const bounds = unobscuredBounds(box, undefined, true, Boolean(arrival.answeredPromptScrollKey), true);
    const rowBounds = row.getBoundingClientRect();
    const groupEndBounds = groupEndRow.getBoundingClientRect();
    const arrivalHeight = Math.max(rowBounds.height, groupEndBounds.bottom - rowBounds.top);
    arrival.measuredHeight = arrivalHeight;
    const visibleHeight = Math.max(0, bounds.bottom - bounds.top);
    if (arrival.mode === undefined && arrivalHeight > visibleHeight) {
      arrival.mode = 'top';
      arrival.locked = true;
      following.current = false;
    } else if (arrival.mode === undefined) {
      arrival.mode = 'bottom';
      if (!arrival.streaming) arrival.locked = true;
    } else if (arrival.mode === 'bottom' && !arrival.locked && arrivalHeight > visibleHeight) {
      arrival.mode = 'top';
      arrival.locked = true;
      following.current = false;
    }

    const maxScrollTop = Math.max(0, box.scrollHeight - box.clientHeight);
    let destination: number;
    if (arrival.mode === 'top') {
      const topInset = Math.min(arrivalTopInset, Math.max(12, visibleHeight / 4));
      const anchorRow = arrival.anchorScrollKey ? registeredRows.current.get(arrival.anchorScrollKey) : undefined;
      if (anchorRow && anchorRow !== row) {
        // The message row also contains its timestamp and padding. Anchor the
        // visible message body so those trailing elements cannot leave its text
        // just above the viewport when a tall reply arrives.
        const anchorBody = anchorRow.querySelector<HTMLElement>('.tb-chat-bubble-body') ?? anchorRow;
        const anchorBodyBounds = anchorBody.getBoundingClientRect();
        const viewportBounds = box.getBoundingClientRect();
        const pinnedBottom = pinnedPromptBottomRef.current?.(anchorRow.dataset.scrollKey ?? '');
        let visibleTailBottom = bounds.top + arrivalVisibleTail;
        if (pinnedBottom !== undefined) {
          // The prompt pins at the top and shrinks to its summary there, so place its
          // whole bubble's bottom where that pinned copy ends: the reply follows it.
          visibleTailBottom = Math.max(visibleTailBottom, viewportBounds.top + box.clientTop + pinnedBottom);
          destination = box.scrollTop + anchorRow.getBoundingClientRect().bottom - visibleTailBottom;
        } else {
          destination = box.scrollTop + anchorBodyBounds.bottom - visibleTailBottom;
        }
        topAnchoredPrompt.current = arrival.answeredPromptScrollKey
          ? { scrollKey: arrival.answeredPromptScrollKey,
            bottomOffset: visibleTailBottom - viewportBounds.top }
          : undefined;
      } else {
        topAnchoredPrompt.current = undefined;
        destination = box.scrollTop + rowBounds.top - (bounds.top + topInset);
      }
    } else {
      // Messages published together form one arrival. If the group fits, keep
      // following its end; if it does not, the first bubble gets the top anchor.
      destination = maxScrollTop;
    }
    destination = Math.max(0, Math.min(maxScrollTop, destination));
    if (arrival.locked && (arrival.lockedTarget === undefined || refreshTopAnchor)) {
      // The prompt chip can appear or change size as this scroll moves prompts
      // above the viewport. Re-measure a top anchor and only move the target
      // farther from the top so a later chip change cannot uncover the reply.
      arrival.lockedTarget = refreshTopAnchor && arrival.lockedTarget !== undefined
        ? Math.min(arrival.lockedTarget, destination) : destination;
    }
    return arrival.lockedTarget ?? destination;
  };
  const cancelArrivalAnimations = () => {
    if (arrivalFrame.current !== undefined) window.cancelAnimationFrame(arrivalFrame.current);
    arrivalFrame.current = undefined;
    if (arrivalStartTime.current !== undefined) {
      arrivalStartTime.current = undefined;
      animating.current = false;
      target.current = undefined;
    }
    for (const animation of arrivalAnimations.current.values()) animation.cancel();
    arrivalAnimations.current.clear();
    arrivalAnimationStarts.current.clear();
  };
  const animateArrivalRow = (row: HTMLElement, startedAt: number, elapsed = 0) => {
    const animation = row.animate?.([
      { opacity: 0, transform: 'translateY(18px)' },
      { opacity: 1, transform: 'translateY(0)' },
    ], { duration: arrivalDuration, easing: arrivalEasing });
    if (!animation) return;
    if (elapsed > 0) animation.currentTime = elapsed;
    arrivalAnimations.current.set(row, animation);
    arrivalAnimationStarts.current.set(row, startedAt);
    animation.onfinish = () => {
      if (arrivalAnimations.current.get(row) !== animation) return;
      arrivalAnimations.current.delete(row);
      arrivalAnimationStarts.current.delete(row);
    };
  };
  const animateArrivalRows = (rows: readonly HTMLElement[]) => {
    const startedAt = performance.now();
    for (const row of rows) {
      if (arrivalAnimations.current.has(row)) continue;
      animateArrivalRow(row, startedAt);
    }
  };
  const startArrivalScroll = (rows: readonly HTMLElement[], reduceMotion: boolean) => {
    const box = viewport.current;
    if (!box) return false;
    if (!reduceMotion) animateArrivalRows(rows);
    if (arrivalStartTime.current !== undefined) return true;

    // An explicit return-to-latest may already have a native smooth scroll in
    // flight. Take it over from its current position so the new row joins it.
    if (animating.current) box.scrollTo({ top: box.scrollTop, behavior: 'instant' });
    animating.current = false;
    target.current = undefined;
    const start = box.scrollTop;
    const startedAt = performance.now();
    arrivalStartTop.current = start;
    arrivalStartTime.current = startedAt;
    animating.current = !reduceMotion;
    const step = (now: number) => {
      const currentBox = viewport.current;
      if (!currentBox || arrivalStartTime.current === undefined) return;
      const incoming = incomingMessageArrival.current;
      const priorMode = incoming?.mode;
      const destination = incoming
        ? incomingMessageTarget(currentBox, incoming)
        : Math.max(0, currentBox.scrollHeight - currentBox.clientHeight);
      if (incoming && incoming.mode !== priorMode) updateLatestControl(currentBox);
      const progress = reduceMotion ? 1 : Math.min(1, Math.max(0, (now - arrivalStartTime.current) / arrivalDuration));
      const needsReducedMotionTopSettle = reduceMotion && incoming?.mode === 'top' &&
        Math.abs(currentBox.scrollTop - destination) > .5;
      target.current = destination;
      if (reduceMotion) currentBox.scrollTo({ top: destination, behavior: 'instant' });
      else currentBox.scrollTop = arrivalStartTop.current + (destination - arrivalStartTop.current) * easeArrival(progress);
      if (progress >= 1) {
        if (!reduceMotion) currentBox.scrollTop = destination;
        if (needsReducedMotionTopSettle) {
          // Wait for the scroll event and Chat's post-commit prompt-chip
          // measurement before deciding whether another instant placement is needed.
          incoming!.awaitingReducedMotionTopCommit = true;
          arrivalFrame.current = undefined;
          arrivalStartTime.current = undefined;
          target.current = undefined;
          animating.current = false;
          updateLatestControl(currentBox);
          capture();
          return;
        }
        arrivalFrame.current = undefined;
        arrivalStartTime.current = undefined;
        target.current = undefined;
        animating.current = false;
        if (!incoming || !incoming.locked) following.current = true;
        const settledArrival = incomingMessageArrival.current;
        if (settledArrival && !settledArrival.streaming) incomingMessageArrival.current = undefined;
        updateLatestControl(currentBox);
        capture();
        return;
      }
      arrivalFrame.current = window.requestAnimationFrame(step);
    };
    arrivalFrame.current = window.requestAnimationFrame(step);
    return true;
  };
  const startArrivalMotion = (rows: readonly HTMLElement[]) => {
    const box = viewport.current;
    if (!box || !arrivalEligibleRef.current || !following.current || userScrollIntent.current ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return false;
    return startArrivalScroll(rows, false);
  };
  const startIncomingMessageArrival = (
    rows: readonly HTMLElement[], scrollKey: string, groupEndScrollKey: string,
  ) => {
    const box = viewport.current;
    if (!box || !arrivalEligibleRef.current || !following.current || userScrollIntent.current) return false;
    const streaming = arrivalStreamingRef.current;
    const orderedMessages = [...messageRows.current.values()];
    const arrivalIndex = orderedMessages.findIndex(row => row.scrollKey === scrollKey);
    const anchor = arrivalIndex > 0 ? orderedMessages[arrivalIndex - 1] : undefined;
    const answeredPrompt = anchor?.prompt ? anchor : undefined;
    topAnchoredPrompt.current = undefined;
    incomingMessageArrival.current = { scrollKey, groupEndScrollKey, anchorScrollKey: anchor?.scrollKey,
      answeredPromptScrollKey: answeredPrompt?.scrollKey,
      streaming, locked: !streaming };
    updateLatestControl(box);
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    return startArrivalScroll(reduceMotion ? [] : rows, reduceMotion);
  };
  const clearUserScrollIntent = () => {
    userScrollIntent.current = false;
    wheelStartTop.current = undefined;
    manualScrollReported.current = false;
    window.clearTimeout(userScrollTimeout.current);
    userScrollTimeout.current = undefined;
  };
  const deferUserScrollIntentExpiry = () => {
    window.clearTimeout(userScrollTimeout.current);
    userScrollTimeout.current = window.setTimeout(clearUserScrollIntent, 250);
  };
  const noteUserScroll = () => {
    latestControlNavigation.current = false;
    if (arrivalStartTime.current !== undefined || arrivalAnimations.current.size > 0) cancelArrivalAnimations();
    if (incomingMessageArrival.current) {
      incomingMessageArrival.current.streaming = false;
      incomingMessageArrival.current.locked = true;
      incomingMessageArrival.current.lockedTarget = undefined;
      incomingMessageArrival.current.awaitingReducedMotionTopCommit = false;
    }
    if (!userScrollIntent.current) manualScrollReported.current = false;
    userScrollIntent.current = true;
    initialSettlePending.current = false;
    pendingLayoutRestoreOffsets.current = [];
    deferUserScrollIntentExpiry();
  };
  const recordLayoutRestoreOffsets = (box: HTMLElement) => {
    pendingLayoutRestoreOffsets.current = [...new Set([
      lastKnownScrollTop.current,
      lastKnownBottom.current,
      box.scrollTop,
    ].filter((offset): offset is number => offset !== undefined))];
  };
  const isPendingLayoutRestore = (scrollTop: number) =>
    pendingLayoutRestoreOffsets.current.some(offset => Math.abs(offset - scrollTop) < 1);
  const capture = () => {
    const box = viewport.current;
    const allChildren = content.current?.children;
    const children = heldHistoryRows.current.size && allChildren
      ? Array.from(allChildren).filter(row => !heldHistoryRows.current.has((row as HTMLElement).dataset.scrollKey ?? ''))
      : allChildren;
    if (!box || !children) return;
    const bounds = following.current ? undefined : box.getBoundingClientRect();
    if (box.clientHeight > 0) viewportHeight.current = box.clientHeight;
    lastKnownScrollTop.current = box.scrollTop;
    lastKnownBottom.current = Math.max(0, box.scrollHeight - box.clientHeight);
    const measuredRows = new Map<HTMLElement, DOMRect>();
    const unseenBounds = unseenMessages.current.size > 0 ? bounds ?? box.getBoundingClientRect() : bounds;
    refreshUnseenMessages(unseenBounds, measuredRows, true);
    anchors.current = [];
    newlyRegisteredRowKeys.current.clear();
    if (following.current) return;
    const anchorBounds = bounds ?? box.getBoundingClientRect();
    const measureRow = (row: HTMLElement) => {
      const measured = measuredRows.get(row);
      if (measured) return measured;
      const rect = row.getBoundingClientRect();
      measuredRows.set(row, rect);
      return rect;
    };
    const remembered = new Set<string>();
    // Direct children are vertically ordered. Locate the viewport without
    // enumerating history, then retain visible rows and one neighbor each side.
    let low = 0;
    let high = children.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (measureRow(children[middle] as HTMLElement).bottom <= anchorBounds.top) low = middle + 1;
      else high = middle;
    }
    const remember = (row: HTMLElement, measured: DOMRect) => {
      const key = row.dataset.scrollKey;
      if (key !== undefined && !remembered.has(key)) {
        remembered.add(key);
        anchors.current.push({ key, top: measured.top - anchorBounds.top + box.scrollTop, height: measured.height });
      }
    };
    for (let i = low; i < children.length; i++) {
      const row = children[i] as HTMLElement;
      const rect = measureRow(row);
      remember(row, rect);
      if (rect.top >= anchorBounds.bottom) break;
    }
    if (low > 0) {
      const previous = children[low - 1] as HTMLElement;
      remember(previous, measureRow(previous));
    }
    // If filtering removes every row around the reader, retain a distant
    // survivor so its old position can keep the transcript from collapsing.
    for (let i = children.length - 1; i >= 0; i--) {
      const lastRow = children[i] as HTMLElement;
      if (lastRow.dataset.scrollKey === undefined) continue;
      remember(lastRow, measureRow(lastRow));
      break;
    }
  };

  const holdNewHistoryRows = (box: HTMLElement) => {
    if (!historyLayoutPending.current || !content.current || newlyRegisteredRowKeys.current.size === 0) return;
    const scrollBase = heldPositionScrollTop.current ?? box.scrollTop;
    const visible = anchors.current.filter(anchor => anchor.top + anchor.height > scrollBase &&
      anchor.top < scrollBase + box.clientHeight && registeredRows.current.has(anchor.key));
    if (visible.length < 2) return;
    const first = registeredRows.current.get(visible[0].key)!;
    const last = registeredRows.current.get(visible[visible.length - 1].key)!;
    // Extra flex children cannot fit between visible rows without moving one.
    // Keep only newly eligible history activity/separators out of layout; the
    // mounted content and timeline order remain intact.
    for (let row = first.nextElementSibling; row && row !== last; row = row.nextElementSibling) {
      if (!(row instanceof HTMLElement)) continue;
      const key = row.dataset.scrollKey;
      if (key === undefined || !newlyRegisteredRowKeys.current.has(key) ||
        !(row.dataset.activityRun !== undefined || row.classList.contains('tb-chat-transition-marker'))) continue;
      if (!heldHistoryRows.current.has(key)) {
        heldHistoryRows.current.set(key, { element: row, display: row.style.display });
        row.style.display = 'none';
      }
    }
  };

  const revealOffscreenHistoryRows = (box: HTMLElement, revealAll = false) => {
    if (heldHistoryRows.current.size === 0) return false;
    const reveal: string[] = [];
    const bounds = box.getBoundingClientRect();
    for (const [key, held] of heldHistoryRows.current) {
      if (!registeredRows.current.has(key)) {
        heldHistoryRows.current.delete(key);
        continue;
      }
      const neighbor = (direction: 'previousElementSibling' | 'nextElementSibling') => {
        let row = held.element[direction] as HTMLElement | null;
        while (row && heldHistoryRows.current.has(row.dataset.scrollKey ?? '')) {
          row = row[direction] as HTMLElement | null;
        }
        return row;
      };
      const previous = neighbor('previousElementSibling');
      const next = neighbor('nextElementSibling');
      // Above: all inserted space precedes the first visible row and the normal
      // anchor restore compensates it. Below: no visible row can follow it.
      if (revealAll || (next && next.getBoundingClientRect().top <= bounds.top) ||
        (previous && previous.getBoundingClientRect().bottom >= bounds.bottom)) {
        reveal.push(key);
      }
    }
    for (const key of reveal) {
      const held = heldHistoryRows.current.get(key)!;
      held.element.style.display = held.display;
      heldHistoryRows.current.delete(key);
    }
    return reveal.length > 0;
  };

  const moveToLatest = (smooth: boolean): boolean => {
    const box = viewport.current;
    if (!box) return false;
    revealOffscreenHistoryRows(box, true);
    const bottom = Math.max(0, box.scrollHeight - box.clientHeight);
    following.current = true;
    if (Math.abs(box.scrollTop - bottom) <= bottomTolerance) {
      animating.current = false;
      target.current = undefined;
      updateLatestControl(box);
      return false;
    }
    if (animating.current && target.current === bottom) return true;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    animating.current = smooth && !reduceMotion;
    target.current = bottom;
    box.scrollTo({ top: bottom, behavior: animating.current ? 'smooth' : 'instant' });
    updateLatestControl(box);
    return true;
  };

  // Scrolling off the newest message shows the Latest control, which adds space below the
  // conversation. That space is not new content, so it must not return the reader to the bottom.
  const measureLayout = (box: HTMLElement): ReconciledLayout => {
    const previous = reconciledLayout.current;
    const clientHeight = box.clientHeight;
    const contentEnd = box.scrollHeight - (Number.parseFloat(getComputedStyle(box).paddingBottom) || 0);
    const bottom = Math.max(0, box.scrollHeight - clientHeight);
    const latestControl = box.dataset.latestControlVisible === 'true';
    const onlyLatestControlSpace = latestControl && previous !== undefined && previous.clientHeight === clientHeight &&
      (previous.latestControl
        ? previous.onlyLatestControlSpace && previous.bottom === bottom
        // scrollHeight is rounded, so the same content can measure up to a pixel apart.
        : !layoutRestored.current && bottom > previous.bottom && Math.abs(contentEnd - previous.contentEnd) <= 1);
    return { contentEnd, clientHeight, bottom, latestControl, onlyLatestControlSpace };
  };

  const updateLayout = (): void => {
    const box = viewport.current;
    if (!box) return;
    reconciledLayout.current = measureLayout(box);
    const { onlyLatestControlSpace } = reconciledLayout.current;
    const previousTail = previousTailRow.current;
    const currentTail = lastArrivalAnchorRow();
    const canAnimateArrival = arrivalEligibleRef.current && following.current && !userScrollIntent.current &&
      !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const appendedRows: HTMLElement[] = [];
    const appendedScrollKeys = new Set<string>();
    const contentElement = content.current;
    if (initialized.current && contentElement) {
      const retainedTail = previousTail && registeredRows.current.get(previousTail.dataset.scrollKey ?? '');
      const afterPreviousTail = retainedTail?.parentElement === contentElement
        ? retainedTail.nextElementSibling
        : previousTail ? null : contentElement.firstElementChild;
      for (let row = afterPreviousTail; row; row = row.nextElementSibling) {
        if (!(row instanceof HTMLElement) || row.dataset.scrollKey === undefined) continue;
        const scrollKey = row.dataset.scrollKey;
        if (seenArrivalRows.current.has(scrollKey)) continue;
        seenArrivalRows.current.add(scrollKey);
        appendedScrollKeys.add(scrollKey);
        appendedRows.push(row);
      }
    } else if (contentElement) {
      // Initial content and catch-up are already on screen; remember them so a
      // later layout change cannot replay their arrival.
      for (const row of contentElement.children) {
        if (row instanceof HTMLElement && row.dataset.scrollKey !== undefined) {
          seenArrivalRows.current.add(row.dataset.scrollKey);
        }
      }
    }
    addAppendedMessageRows(appendedScrollKeys);
    previousTailRow.current = currentTail;
    for (const [row, animation] of [...arrivalAnimations.current]) {
      if (row.parentElement === content.current) continue;
      const scrollKey = row.dataset.scrollKey;
      const replacement = scrollKey?.startsWith('local-') ? registeredRows.current.get(scrollKey) : undefined;
      const startedAt = arrivalAnimationStarts.current.get(row);
      const elapsed = startedAt === undefined ? arrivalDuration : performance.now() - startedAt;
      if (replacement && replacement !== row && replacement.parentElement === content.current &&
        startedAt !== undefined && elapsed >= 0 && elapsed < arrivalDuration) {
        animation.cancel();
        arrivalAnimations.current.delete(row);
        arrivalAnimationStarts.current.delete(row);
        animateArrivalRow(replacement, startedAt, elapsed);
        continue;
      }
      animation.cancel();
      arrivalAnimations.current.delete(row);
      arrivalAnimationStarts.current.delete(row);
    }

    let incoming = incomingMessageArrival.current;
    if (incoming?.streaming && !arrivalStreamingRef.current) {
      incoming.streaming = false;
      incoming.locked = true;
    }
    if (arrivalStartTime.current !== undefined &&
      (userScrollIntent.current || !arrivalEligibleRef.current || (!following.current && !incoming))) {
      cancelArrivalAnimations();
    }
    if (arrivalStartTime.current !== undefined && canAnimateArrival && appendedRows.length &&
      incoming?.mode !== 'top') {
      // A later bottom item extends the destination. Restart from the current
      // offset so that change cannot jump the next frame forward mid-glide.
      arrivalStartTop.current = box.scrollTop;
      arrivalStartTime.current = performance.now();
    }
    if (arrivalStartTime.current !== undefined && !incoming && canAnimateArrival && appendedRows.length) {
      animateArrivalRows(appendedRows);
    }

    const firstAppendedMessage = [...appendedScrollKeys].find(scrollKey =>
      !scrollKey.startsWith('local-') && messageRows.current.get(scrollKey)?.role === 'assistant');
    if (firstAppendedMessage && firstAppendedMessage !== incoming?.scrollKey &&
      arrivalEligibleRef.current && following.current && !userScrollIntent.current) {
      const appendedMessageKeys = [...appendedScrollKeys].filter(scrollKey =>
        !scrollKey.startsWith('local-') && messageRows.current.has(scrollKey));
      const groupEndScrollKey = appendedMessageKeys.at(-1) ?? firstAppendedMessage;
      const started = startIncomingMessageArrival(canAnimateArrival ? appendedRows : [], firstAppendedMessage, groupEndScrollKey);
      if (started) {
        capture();
        return;
      }
    }

    incoming = incomingMessageArrival.current;
    if (incoming) {
      if (!incoming.locked && canAnimateArrival && appendedRows.length) animateArrivalRows(appendedRows);
      if (incoming.streaming && !incoming.locked) {
        const previousHeight = incoming.measuredHeight;
        const destination = incomingMessageTarget(box, incoming);
        const followsPinnedPrompt = pinnedPromptBottomRef.current !== undefined &&
          incoming.answeredPromptScrollKey !== undefined;
        if (followsPinnedPrompt && viewportResized(box)) {
          // Reconcile the viewport before paint, even when reply growth started a glide.
          recordLayoutRestoreOffsets(box);
          cancelArrivalAnimations();
          box.scrollTop = destination;
          updateLatestControl(box);
          capture();
          return;
        }
        const glidePastPrompt = canAnimateArrival && followsPinnedPrompt && previousHeight !== undefined &&
          (incoming.measuredHeight ?? previousHeight) > previousHeight + .5;
        if (arrivalStartTime.current !== undefined) {
          // Start from the position already on screen if a chunk changes the destination.
          if (glidePastPrompt && target.current !== undefined && Math.abs(target.current - destination) > .5) {
            arrivalStartTop.current = box.scrollTop;
            arrivalStartTime.current = performance.now();
          }
          target.current = destination;
          updateLatestControl(box);
          capture();
          return;
        }
        if (incoming.locked) {
          const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
          startArrivalScroll([], reduceMotion);
        } else if (Math.abs(box.scrollTop - destination) > .5) {
          if (glidePastPrompt) startArrivalScroll([], false);
          else box.scrollTop = destination;
        }
        updateLatestControl(box);
        capture();
        return;
      }
    }

    if (arrivalStartTime.current !== undefined) {
      const activeArrival = incomingMessageArrival.current;
      target.current = activeArrival
        ? incomingMessageTarget(box, activeArrival)
        : Math.max(0, box.scrollHeight - box.clientHeight);
      updateLatestControl(box);
      capture();
      return;
    }
    if (!incoming && appendedRows.length && canAnimateArrival && startArrivalMotion(appendedRows)) {
      capture();
      return;
    }

    const resized = viewportResized(box);
    const bottom = Math.max(0, box.scrollHeight - box.clientHeight);
    const layoutChanged = lastKnownBottom.current !== undefined && Math.abs(bottom - lastKnownBottom.current) > .5;
    const keepScrolledOffLatest = onlyLatestControlSpace && !initialSettlePending.current;
    if (following.current && !userScrollIntent.current && !keepScrolledOffLatest &&
      (resized || layoutChanged)) recordLayoutRestoreOffsets(box);
    if (!initialized.current) {
      if (!latestReady.current) return;
      initialized.current = true;
      initialSettlePending.current = true;
      if (!moveToLatest(false) && !shouldKeepInitialSettleRef.current(box)) initialSettlePending.current = false;
    } else if (following.current && !userScrollIntent.current && keepScrolledOffLatest) {
      updateLatestControl(box);
    } else if (following.current && !userScrollIntent.current) {
      // Layout corrections run before paint. Smooth-scrolling here exposes a
      // temporary gap whenever a caption, message, or optional tool row changes
      // height while the reader is following the latest content.
      const moved = moveToLatest(false);
      if (initialSettlePending.current && !moved && !shouldKeepInitialSettleRef.current(box)) initialSettlePending.current = false;
    } else if (!following.current) {
      // Content changes should preserve the reader's current anchor rather
      // than compete with a still-running manual smooth scroll.
      if (animating.current) {
        box.scrollTo({ top: box.scrollTop, behavior: 'instant' });
        animating.current = false;
        target.current = undefined;
      }
      holdNewHistoryRows(box);
      const rows = registeredRows.current;
      const survivor = anchors.current.find(anchor => rows.has(anchor.key));
      if (survivor) {
        // Retain the next visible row if filtering removed the original anchor.
        box.style.removeProperty('--tb-chat-anchor-space');
        const offset = rows.get(survivor.key)!.getBoundingClientRect().top - box.getBoundingClientRect().top;
        const currentScrollTop = box.scrollTop;
        const currentBottom = Math.max(0, box.scrollHeight - box.clientHeight);
        const previousScrollTop = lastKnownScrollTop.current;
        const previousBottom = lastKnownBottom.current;
        // A native scroll can reach scrollTop before its scroll event is
        // delivered; normally preserve that current position and add only the
        // content's anchor shift. A shrink can also make the browser clamp
        // scrollTop to the new bottom before this correction runs. In that
        // case, reconstruct the pre-clamp position so the same shift is applied
        // once rather than treating the clamp as reader movement.
        const wasClampedByShrink = !userScrollIntent.current &&
          previousScrollTop !== undefined && previousBottom !== undefined &&
          previousBottom > currentBottom + .5 && previousScrollTop > currentBottom + .5 &&
          currentScrollTop >= currentBottom - .5;
        const heldScrollTop = heldPositionCount.current > 0 ? heldPositionScrollTop.current : undefined;
        // A browser may have already adjusted scrollTop for prepended history
        // by the time this layout effect runs. Use the reading offset captured
        // when loading began so that adjustment is not added a second time.
        const scrollBase = heldScrollTop ?? (wasClampedByShrink ? previousScrollTop! : currentScrollTop);
        const anchorShift = currentScrollTop + offset - survivor.top;
        const wanted = scrollBase + anchorShift;
        // A removed first row can require negative scrollTop; browsers clamp it.
        if (wanted < 0) box.style.setProperty('--tb-chat-anchor-space', `${-wanted}px`);
        if (Math.abs(box.scrollTop - Math.max(0, wanted)) > .5) box.scrollTop = Math.max(0, wanted);
        // The next capture uses this corrected offset as its anchor base too.
        if (heldPositionCount.current > 0) heldPositionScrollTop.current = box.scrollTop;
      }
      updateLatestControl(box);
    }
    const settledArrival = incomingMessageArrival.current;
    if (settledArrival && !settledArrival.streaming && !settledArrival.awaitingReducedMotionTopCommit &&
      arrivalStartTime.current === undefined) {
      incomingMessageArrival.current = undefined;
    }
    capture();
    if (heldPositionCount.current === 0) historyLayoutPending.current = false;
    // Evaluate offscreen positions only after compensating prepended content.
    // Otherwise that temporary displacement could admit rows still in view.
    if (!following.current && revealOffscreenHistoryRows(box)) updateLayout();
  };
  const currentUpdate = useRef(updateLayout);
  currentUpdate.current = updateLayout;
  const reconcileViewportLayout = useCallback(() => currentUpdate.current(), []);
  const reconcileReducedMotionTopAnchor = useCallback(() => {
    const box = viewport.current;
    const arrival = incomingMessageArrival.current;
    if (!box || !arrival?.awaitingReducedMotionTopCommit) return;
    const destination = incomingMessageTarget(box, arrival);
    if (Math.abs(box.scrollTop - destination) > .5) {
      target.current = destination;
      box.scrollTo({ top: destination, behavior: 'instant' });
      updateLatestControl(box);
      capture();
      return;
    }

    arrival.awaitingReducedMotionTopCommit = false;
    target.current = undefined;
    if (!arrival.streaming) incomingMessageArrival.current = undefined;
    updateLatestControl(box);
    capture();
  }, []);

  useLayoutEffect(updateLayout, [revision]);
  useLayoutEffect(() => {
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => currentUpdate.current());
    if (content.current) observer?.observe(content.current);
    const box = viewport.current;
    if (box) {
      observer?.observe(box);
      box.addEventListener('scrollend', clearUserScrollIntent);
    }
    return () => {
      observer?.disconnect();
      box?.removeEventListener('scrollend', clearUserScrollIntent);
      cancelArrivalAnimations();
      clearUserScrollIntent();
    };
  }, []);

  const onScroll = () => {
    const box = viewport.current;
    if (!box) return;
    const readerInitiated = userScrollIntent.current;
    if (readerInitiated) latestControlNavigation.current = false;
    if (readerInitiated && heldPositionCount.current > 0) heldPositionScrollTop.current = box.scrollTop;
    const previousTop = wheelStartTop.current ?? lastKnownScrollTop.current;
    wheelStartTop.current = undefined;
    if (readerInitiated && !manualScrollReported.current && previousTop !== undefined &&
        Math.abs(box.scrollTop - previousTop) >= 1) {
      manualScrollReported.current = true;
      onManualScrollRef.current?.();
    }
    if (readerInitiated && arrivalStartTime.current !== undefined) cancelArrivalAnimations();
    if (readerInitiated) deferUserScrollIntentExpiry();
    const resized = viewportResized(box);
    const bottom = Math.max(0, box.scrollHeight - box.clientHeight);
    const layoutChanged = lastKnownBottom.current !== undefined && Math.abs(bottom - lastKnownBottom.current) > .5;
    if (following.current && !readerInitiated && (resized || layoutChanged) &&
      !measureLayout(box).onlyLatestControlSpace) recordLayoutRestoreOffsets(box);
    const currentDistance = distance(box);
    const reachedTarget = arrivalStartTime.current === undefined && target.current !== undefined &&
      Math.abs(box.scrollTop - target.current) < 1;
    if (reachedTarget) {
      animating.current = false;
      target.current = undefined;
      if (!shouldKeepInitialSettleRef.current(box)) initialSettlePending.current = false;
    } else if (!animating.current) {
      target.current = undefined;
    }
    if (arrivalStartTime.current !== undefined && !readerInitiated) {
      const incoming = incomingMessageArrival.current;
      if (resized && incoming?.streaming && !incoming.locked && incoming.answeredPromptScrollKey !== undefined &&
        pinnedPromptBottomRef.current !== undefined) {
        updateLayout();
        return;
      }
      target.current = incoming ? incomingMessageTarget(box, incoming) : bottom;
      updateLatestControl(box);
      capture();
      return;
    }
    // Intermediate animation frames are not a user's decision to leave the tail.
    if (resized) {
      if (readerInitiated) {
        initialSettlePending.current = false;
        following.current = isAtLatest(box);
        if (following.current) incomingMessageArrival.current = undefined;
        else if (incomingMessageArrival.current) {
          incomingMessageArrival.current.streaming = false;
          incomingMessageArrival.current.locked = true;
          incomingMessageArrival.current.lockedTarget = undefined;
        }
      } else if (following.current) {
        if (!moveToLatest(false) && initialSettlePending.current && !shouldKeepInitialSettleRef.current(box)) initialSettlePending.current = false;
      }
    } else if (!animating.current) {
      if (readerInitiated) {
        layoutRestored.current = false;
        initialSettlePending.current = false;
        following.current = isAtLatest(box);
        if (following.current) incomingMessageArrival.current = undefined;
        else if (incomingMessageArrival.current) {
          incomingMessageArrival.current.streaming = false;
          incomingMessageArrival.current.locked = true;
          incomingMessageArrival.current.lockedTarget = undefined;
        }
      } else if (following.current && currentDistance > bottomThreshold && initialSettlePending.current && latestReady.current) {
        // Correct only the initial browser restoration before the first settle.
        moveToLatest(false);
      } else {
        const restoredLayoutOffset = isPendingLayoutRestore(box.scrollTop);
        layoutRestored.current = restoredLayoutOffset;
        if (restoredLayoutOffset) pendingLayoutRestoreOffsets.current = [];
        else if (pendingLayoutRestoreOffsets.current.length > 0 && currentDistance > 1) pendingLayoutRestoreOffsets.current = [];
        if (following.current && currentDistance > bottomThreshold && restoredLayoutOffset) {
          // After startup, correct only offsets that match a measured layout restore.
          moveToLatest(false);
        } else {
          following.current = isAtLatest(box);
        }
      }
    }
    updateLatestControl(box);
    capture();
    if (revealOffscreenHistoryRows(box, following.current)) updateLayout();
  };

  const interrupt = () => {
    const box = viewport.current;
    if (!box) return;
    const resized = viewportResized(box);
    if (arrivalStartTime.current !== undefined || arrivalAnimations.current.size > 0) {
      cancelArrivalAnimations();
    } else {
      if (animating.current) box.scrollTo({ top: box.scrollTop, behavior: 'instant' });
      animating.current = false;
      target.current = undefined;
    }
    if (resized) {
      if (following.current) moveToLatest(false);
    } else if (userScrollIntent.current) {
      initialSettlePending.current = false;
      following.current = isAtLatest(box);
    }
    capture();
  };
  const onWheel = (deltaY: number) => {
    // A compositor scroll can already be visible when wheel is delivered.
    // Keep its previous offset for the scroll event before interrupt captures the new one.
    const previous = lastKnownScrollTop.current;
    const top = viewport.current?.scrollTop;
    if (previous !== undefined && top !== undefined && (top - previous) * Math.sign(deltaY) >= 1) {
      wheelStartTop.current ??= previous;
    }
    interrupt();
    if (deltaY !== 0) noteUserScroll();
  };
  const holdPosition = () => {
    // Older-page loading captures current intent; it must not turn an initial
    // underfilled view at the latest message into an away-from-bottom reading.
    interrupt();
    if (heldPositionCount.current === 0) heldPositionScrollTop.current = viewport.current?.scrollTop;
    heldPositionCount.current++;
    historyLayoutPending.current = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      heldPositionCount.current = Math.max(0, heldPositionCount.current - 1);
      if (heldPositionCount.current === 0) {
        heldPositionScrollTop.current = undefined;
        // React may commit the published history after the request settles.
        historyLayoutPending.current = true;
      }
    };
  };
  const preserveVisiblePosition = () => {
    // Explicit folding controls should reveal their content immediately.
    historyLayoutPending.current = false;
    const box = viewport.current;
    if (!box) return;
    initialSettlePending.current = false;
    if (arrivalStartTime.current !== undefined || arrivalAnimations.current.size > 0) {
      cancelArrivalAnimations();
    } else {
      if (animating.current) box.scrollTo({ top: box.scrollTop, behavior: 'instant' });
      animating.current = false;
      target.current = undefined;
    }
    // Expanding an activity run is not reader intent to leave the latest edge.
    updateLatestControl(box);
    capture();
  };
  const scrollBy = (amount: number) => {
    const box = viewport.current;
    if (!box || !Number.isFinite(amount) || amount === 0) return;
    incomingMessageArrival.current = undefined;
    topAnchoredPrompt.current = undefined;
    if (arrivalStartTime.current !== undefined || arrivalAnimations.current.size > 0) cancelArrivalAnimations();
    initialSettlePending.current = false;
    const bottom = Math.max(0, box.scrollHeight - box.clientHeight);
    // Repeat events build on the pending destination, so held keys continue
    // moving instead of repeatedly resetting the same smooth scroll.
    const origin = animating.current && target.current !== undefined ? target.current : box.scrollTop;
    const destination = Math.max(0, Math.min(bottom, origin + amount));
    if (Math.abs(destination - origin) < 1) {
      if (!animating.current) {
        following.current = isAtLatest(box);
        updateLatestControl(box);
        capture();
      }
      return;
    }
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    animating.current = !reduceMotion;
    target.current = animating.current ? destination : undefined;
    following.current = isAtLatest(box, destination);
    updateLatestControl(box);
    box.scrollTo({ top: destination, behavior: animating.current ? 'smooth' : 'instant' });
    if (!animating.current) {
      following.current = isAtLatest(box);
      updateLatestControl(box);
    }
    capture();
  };
  // Inline answer editing takes precedence over following later messages.
  // Use the same reading state as explicit navigation so resize reconciliation
  // cannot immediately undo the correction.
  const revealFocusedDecisionAnswer = () => {
    const box = viewport.current;
    const input = document.activeElement;
    if (!box || !(input instanceof HTMLTextAreaElement) ||
      !box.contains(input) || !input.closest('.tb-chat-decision-custom')) return;
    const bounds = unobscuredBounds(box, undefined, true);
    const visual = window.visualViewport;
    const pinLine = Number.parseFloat(getComputedStyle(box).getPropertyValue('--tb-chat-pin-line')) || 0;
    const top = Math.max(bounds.top, box.getBoundingClientRect().top + pinLine, visual?.offsetTop ?? 0) + 4;
    const bottom = Math.min(bounds.bottom, visual ? visual.offsetTop + visual.height : window.innerHeight) - 4;
    if (bottom <= top) return;
    const rect = input.getBoundingClientRect();
    const delta = rect.top < top ? rect.top - top
      : rect.bottom > bottom ? Math.min(rect.bottom - bottom, rect.top - top) : 0;
    if (Math.abs(delta) < 1) return;
    cancelArrivalAnimations();
    initialSettlePending.current = false;
    incomingMessageArrival.current = undefined;
    topAnchoredPrompt.current = undefined;
    animating.current = false;
    target.current = undefined;
    const destination = Math.max(0, Math.min(box.scrollHeight - box.clientHeight, box.scrollTop + delta));
    following.current = isAtLatest(box, destination);
    box.scrollTo({ top: destination, behavior: 'instant' });
    updateLatestControl(box);
    capture();
  };
  const scrollToLatestCore = (keepControlHidden: boolean) => {
    const box = viewport.current;
    if (!box) return;
    if (!keepControlHidden) latestControlNavigation.current = false;
    incomingMessageArrival.current = undefined;
    topAnchoredPrompt.current = undefined;
    if (arrivalStartTime.current !== undefined || arrivalAnimations.current.size > 0) cancelArrivalAnimations();
    initialSettlePending.current = false;
    // Keep keyboard navigation somewhere useful after its button disappears.
    if (document.activeElement?.getAttribute('data-scroll-latest') === 'true') box.focus({ preventScroll: true });
    moveToLatest(true);
  };

  const scrollToLatest = () => scrollToLatestCore(false);

  const scrollToLatestFromControl = () => {
    // The floating control is local navigation. A pending wheel or key intent
    // must not turn its programmatic scroll into a read-marker write.
    clearUserScrollIntent();
    const box = viewport.current;
    if (!box) return;
    if (document.activeElement?.getAttribute('data-scroll-latest') === 'true') box.focus({ preventScroll: true });
    // Hiding the control removes its extra tail padding. Apply that layout first
    // so the smooth scroll uses one stable destination from start to finish.
    latestControlNavigation.current = true;
    setShowLatest(false);
    requestAnimationFrame(() => {
      if (latestControlNavigation.current) scrollToLatestCore(true);
    });
  };

  const scrollToNextUnseen = (): boolean => {
    const box = viewport.current;
    if (!box) return false;
    incomingMessageArrival.current = undefined;
    topAnchoredPrompt.current = undefined;
    const bounds = unobscuredBounds(box);
    const measuredRows = new Map<HTMLElement, DOMRect>();
    refreshUnseenMessages(bounds, measuredRows);
    const rowBounds = (row: HTMLElement) => measuredRows.get(row) ?? row.getBoundingClientRect();
    const next = [...unseenMessages.current.entries()].find(([key, scrollKey]) => {
      if (!messageRows.current.has(key)) return false;
      const row = registeredRows.current.get(scrollKey);
      if (!row) return false;
      const rect = rowBounds(row);
      return !(rect.bottom > bounds.top && rect.top < bounds.bottom);
    });
    if (!next) return false;
    const row = registeredRows.current.get(next[1]);
    if (!row) return false;
    const rect = rowBounds(row);
    const visibleHeight = Math.max(0, bounds.bottom - bounds.top);
    let destination = box.scrollTop;
    if (rect.height > visibleHeight || rect.top < bounds.top) {
      destination += rect.top - bounds.top;
    } else if (rect.bottom > bounds.bottom) {
      destination += rect.bottom - bounds.bottom;
    }
    const bottom = Math.max(0, box.scrollHeight - box.clientHeight);
    destination = Math.max(0, Math.min(bottom, destination));
    if (arrivalStartTime.current !== undefined || arrivalAnimations.current.size > 0) cancelArrivalAnimations();
    clearUserScrollIntent();
    if (animating.current) box.scrollTo({ top: box.scrollTop, behavior: 'instant' });
    animating.current = false;
    target.current = undefined;
    initialSettlePending.current = false;
    setUnseenControlPrimed(true);
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    animating.current = !reduceMotion && Math.abs(destination - box.scrollTop) >= 1;
    target.current = animating.current ? destination : undefined;
    following.current = isAtLatest(box, destination);
    box.scrollTo({ top: destination, behavior: animating.current ? 'smooth' : 'instant' });
    updateLatestControl(box);
    capture();
    return true;
  };

  const arriveOwnMessages = (scrollKeys: readonly string[]) => {
    const box = viewport.current;
    if (!box) return;
    incomingMessageArrival.current = undefined;
    topAnchoredPrompt.current = undefined;
    initialSettlePending.current = false;
    for (const key of scrollKeys) {
      unseenMessages.current.delete(key);
      knownMessages.current.add(key);
    }
    setUnseenMessageCount(unseenMessages.current.size);
    setUnseenControlPrimed(false);
    // A deliberate send from older history keeps the existing behavior of
    // bringing that prompt into view. Arrival motion itself belongs to rows
    // appended while the reader was already following the bottom.
    if (!following.current) {
      moveToLatest(true);
      capture();
      return;
    }
    following.current = true;
    setShowLatest(false);
    const rows = scrollKeys.flatMap(key => {
      const row = registeredRows.current.get(key);
      return row ? [row] : [];
    });
    if (rows.length && startArrivalMotion(rows)) {
      capture();
      return;
    }
    moveToLatest(true);
    capture();
  };

  const unseenButtonLabel = unseenMessageCount > 0 && !unseenControlPrimed
    ? `${unseenMessageCount} unseen message${unseenMessageCount === 1 ? '' : 's'}`
    : 'Scroll to bottom';

  const getTopAnchoredPromptScrollKey = useCallback(() => {
    const anchor = topAnchoredPrompt.current;
    const box = viewport.current;
    const row = anchor ? registeredRows.current.get(anchor.scrollKey) : undefined;
    if (!anchor || !box || !row) {
      topAnchoredPrompt.current = undefined;
      return undefined;
    }
    const viewportBounds = box.getBoundingClientRect();
    const rowBounds = row.getBoundingClientRect();
    const bottomOffset = rowBounds.bottom - viewportBounds.top;
    if (!Number.isFinite(bottomOffset) || bottomOffset <= 0 ||
      bottomOffset > anchor.bottomOffset + arrivalTopInset) {
      topAnchoredPrompt.current = undefined;
      return undefined;
    }
    return anchor.scrollKey;
  }, []);

  return { viewport, content, registerRow, getRow, showLatest, hideLatestControl, unseenMessageCount, unseenButtonLabel,
    hasUnseenButtonCount: unseenMessageCount > 0 && !unseenControlPrimed, setMessageRows, onScroll, onWheel, interrupt,
    holdPosition, preserveVisiblePosition, scrollBy, scrollToLatest, scrollToLatestFromControl, scrollToNextUnseen, arriveOwnMessages,
    noteUserScroll, revealFocusedDecisionAnswer, reconcileViewportLayout, reconcileReducedMotionTopAnchor, getTopAnchoredPromptScrollKey };
}
