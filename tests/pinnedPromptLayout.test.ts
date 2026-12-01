import { describe, expect, it } from 'vitest';
import { EASE_DISTANCE, PUSH_GAP, cardWindow, currentTurn, easeTimeline, isPinned, pinEase, railRest, stickyCardTop, timelineEase } from '../src/pinnedPromptLayout';

// The model's claims, checked against the rule a browser applies to a sticky box inside its
// containing block (`stickyCardTop`). The real-browser check of the same claims is the
// preview harness probe; these tests show the model itself cannot produce a bad state.

interface Prompt {
  /** Natural top in scroll-content coordinates. */
  readonly top: number;
  readonly height: number;
  /** Height of the prompt's compact card. Never more than the line cap allows (CSS). */
  readonly card: number;
}

const PIN_LINE = 10;

/** Everything the page would show at one scroll position, in scrollport coordinates. */
function frame(scrollTop: number, prompts: readonly Prompt[], conversationEnd: number) {
  return prompts.map((prompt, index) => {
    const edges = { top: prompt.top - scrollTop, bottom: prompt.top + prompt.height - scrollTop };
    const next = prompts[index + 1];
    const rest = railRest({ top: prompt.top, bottom: prompt.top + prompt.height },
      next && { top: next.top, bottom: next.top + next.height }, conversationEnd);
    const railHeight = prompt.height + rest;
    const cardTop = stickyCardTop(scrollTop, prompt.top, railHeight, prompt.card, PIN_LINE);
    const card = { top: cardTop, bottom: cardTop + prompt.card };
    return { prompt: edges, card, railBottom: edges.top + railHeight, pinned: isPinned(edges, card), ease: pinEase(edges, card),
      height: prompt.height, timeline: timelineEase(edges.bottom, easeTimeline(PIN_LINE, prompt.height, prompt.card, railHeight)),
      span: easeTimeline(PIN_LINE, prompt.height, prompt.card, railHeight)?.span };
  });
}

/** A deterministic pseudo-random number in [0, 1). */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

/** A conversation: prompts of mixed heights, back to back or with replies between them. */
function conversation(seed: number): { prompts: Prompt[]; end: number } {
  const next = random(seed);
  const prompts: Prompt[] = [];
  let top = 16 + next() * 40;
  const count = 2 + Math.floor(next() * 7);
  for (let index = 0; index < count; index++) {
    const card = next() < .5 ? 51.5 : 71;
    // From shorter than its own card to many times the pane.
    const height = [40, card, card + .25, 80, 120, 300, 900, 2400][Math.floor(next() * 8)];
    prompts.push({ top, height, card });
    // The next prompt follows at once (16px row gap), after a short reply, or after a long one.
    top += height + 16 + [0, 0, 90, 400, 1500][Math.floor(next() * 5)];
  }
  return { prompts, end: top + next() * 600 };
}

const overlap = (a: { top: number; bottom: number }, b: { top: number; bottom: number }) =>
  Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);

describe('pinned prompt model', () => {
  const conversations = Array.from({ length: 60 }, (_, seed) => conversation(seed + 1));
  type Shown = ReturnType<typeof frame>;

  /** Every scroll position of every conversation, 1.5px apart; returns the first few failures. */
  function sweep(check: (shown: Shown, fail: (what: string) => void) => void, step = 1.5): string[] {
    const failures: string[] = [];
    conversations.forEach(({ prompts, end }, index) => {
      for (let scrollTop = -80; scrollTop <= end + 80; scrollTop += step) {
        check(frame(scrollTop, prompts, end), what => {
          if (failures.length < 5) failures.push(`conversation ${index + 1} at ${scrollTop}: ${what}`);
        });
      }
    });
    return failures;
  }

  it('a seen card never reaches into another prompt or another seen card, at any scroll position', () => {
    let seen = 0;
    expect(sweep((shown, fail) => shown.forEach((entry, index) => {
      if (!entry.pinned) return;
      seen++;
      shown.forEach((other, otherIndex) => {
        if (otherIndex === index) return;
        if (overlap(entry.card, other.prompt) > 1e-9) fail(`card ${index} reaches into prompt ${otherIndex}`);
        if (other.pinned && overlap(entry.card, other.card) > 1e-9) fail(`card ${index} reaches into card ${otherIndex}`);
      });
      // The prompt pushing it keeps the push gap.
      const next = shown[index + 1];
      if (next && next.prompt.top - entry.card.bottom < PUSH_GAP - 1e-9) fail(`card ${index} is closer than the push gap to the next prompt`);
    }))).toEqual([]);
    expect(seen).toBeGreaterThan(10000);
  });

  it('a seen card is at the pin line, or above it only while its turn\'s end pushes it off', () => {
    expect(sweep((shown, fail) => {
      for (const [index, entry] of shown.entries()) {
        if (!entry.pinned) continue;
        if (entry.card.top > PIN_LINE + 1e-9) fail(`card ${index} is below the pin line`);
        if (entry.card.top < PIN_LINE - 1e-9 && Math.abs(entry.card.bottom - entry.railBottom) > 1e-6) fail(`card ${index} is above the pin line without being pushed`);
      }
      if (shown.filter(entry => entry.pinned && Math.abs(entry.card.top - PIN_LINE) < 1e-9).length > 1) fail('two cards at the pin line');
    })).toEqual([]);
  });

  it('a card is seen exactly when it stands in for its prompt: held by the browser, with nothing of the prompt below it', () => {
    expect(sweep((shown, fail) => {
      for (const [index, entry] of shown.entries()) {
        const below = entry.prompt.bottom - entry.card.bottom;
        const held = entry.card.top - entry.prompt.top > .5;
        // Seen: no more than rounding of the prompt shows under the card. Unseen: the prompt
        // itself is what the reader sees there. It is never hidden, so no position shows neither.
        if (entry.pinned !== (held && below <= 1.5)) fail(`card ${index} seen=${entry.pinned} held=${held} below=${below}`);
      }
    })).toEqual([]);
  });

  it('starts every ease from nothing: no prompt\'s text changes at the moment the browser takes hold of its box', () => {
    let previous: Shown | undefined;
    expect(sweep((shown, fail) => {
      if (previous && previous.length === shown.length && Math.abs(previous[0].prompt.top - shown[0].prompt.top - .5) < 1e-6) {
        shown.forEach((entry, index) => {
          const before = previous![index];
          const toShrink = entry.height - (entry.card.bottom - entry.card.top);
          // A prompt no taller than its box has nothing to shrink through: its summary simply takes over.
          // Any other ease begins with no more than half a pixel's share of the distance it runs over.
          const share = .5 / Math.min(EASE_DISTANCE, Math.max(1, toShrink - 2));
          if (toShrink >= 2 && before.ease === 0 && entry.ease > share + 1e-9) fail(`card ${index} ease started at ${entry.ease}`);
        });
      }
      previous = shown;
    }, .5)).toEqual([]);
  });

  it('eases a prompt\'s text into its summary only while it is held, and pins exactly when the ease completes', () => {
    expect(sweep((shown, fail) => {
      for (const [index, entry] of shown.entries()) {
        if (!(entry.ease >= 0 && entry.ease <= 1)) fail(`card ${index} ease ${entry.ease}`);
        // Pinned and fully eased are one condition, so a stopped box is always the summary.
        if (entry.pinned !== (entry.ease === 1)) fail(`card ${index} pinned=${entry.pinned} ease=${entry.ease}`);
        // A prompt in its natural place shows its own text, whatever its size.
        if (entry.ease > 0 && entry.card.top - entry.prompt.top <= .5) fail(`card ${index} eases without being held`);
        // The ease belongs to the end of the shrink: never while more than its distance is left to go.
        if (entry.ease > 0 && entry.prompt.bottom - entry.card.bottom > EASE_DISTANCE + 1.5) fail(`card ${index} eases too early`);
      }
    })).toEqual([]);
  });

  it('gives the stylesheet\'s scroll timeline the same ease as script, at every scroll position', () => {
    // The timeline is what a browser paints with; script's value is the fallback and the
    // pointer state. They must agree, or a frame could show one look and act on another.
    for (let seed = 1; seed <= 40; seed++) {
      const { prompts, end } = conversation(seed);
      for (let scrollTop = -40; scrollTop <= end; scrollTop += .5) {
        frame(scrollTop, prompts, end).forEach((entry, index) => {
          const difference = Math.abs(entry.timeline - entry.ease);
          // A prompt no taller than its box ramps over the one pixel after it is held, where script jumps.
          const atHold = entry.span === 1 && entry.prompt.top <= PIN_LINE - .5 && entry.prompt.top >= PIN_LINE - 1.5;
          if (difference > 1e-9 && !atHold) {
            throw new Error(`seed ${seed} scroll ${scrollTop} prompt ${index}: timeline ${entry.timeline}, script ${entry.ease}`);
          }
          // Wherever the prompt is in its natural place, the timeline shows its own text.
          if (entry.prompt.top >= PIN_LINE && entry.timeline !== 0) throw new Error(`seed ${seed} scroll ${scrollTop} prompt ${index}: eased in its natural place`);
        });
      }
    }
  }, 30_000);

  it('eases smoothly: half a pixel of scrolling never changes a tall prompt\'s ease by more than its share', () => {
    let previous: Shown | undefined;
    let eased = 0;
    expect(sweep((shown, fail) => {
      if (previous && previous.length === shown.length && Math.abs(previous[0].prompt.top - shown[0].prompt.top - .5) < 1e-6) {
        shown.forEach((entry, index) => {
          // Prompts with the whole ease distance to shrink through. Shorter ones ease faster.
          if (entry.height - (entry.card.bottom - entry.card.top) < EASE_DISTANCE + 2) return;
          const change = entry.ease - previous![index].ease;
          if (change < -1e-9) fail(`card ${index} ease went back by ${change} while scrolling on`);
          if (change > .5 / EASE_DISTANCE + 1e-9) fail(`card ${index} ease jumped by ${change}`);
          if (entry.ease > 0 && entry.ease < 1) eased++;
        });
      }
      previous = shown;
    }, .5)).toEqual([]);
    expect(eased).toBeGreaterThan(1000);
  });

  it('moves a card no faster than the scroll, so nothing jumps', () => {
    let previous: Shown | undefined;
    expect(sweep((shown, fail) => {
      // A new conversation starts again at the top.
      if (previous && previous.length === shown.length && Math.abs(previous[0].prompt.top - shown[0].prompt.top - .5) < 1e-6) {
        shown.forEach((entry, index) => {
          if (Math.abs(entry.card.top - previous![index].card.top) > .5 + 1e-9) fail(`card ${index} moved ${entry.card.top - previous![index].card.top}`);
        });
      }
      previous = shown;
    }, .5)).toEqual([]);
  });

  it('is the same whichever way the reader arrives', () => {
    const { prompts, end } = conversations[3];
    const forward = [];
    for (let scrollTop = 0; scrollTop <= end; scrollTop += 7) forward.push(frame(scrollTop, prompts, end));
    const backward = [];
    for (let scrollTop = Math.floor(end / 7) * 7; scrollTop >= 0; scrollTop -= 7) backward.unshift(frame(scrollTop, prompts, end));
    expect(backward).toEqual(forward);
  });

  it('shows a prompt\'s card where follow-scroll parks it: its bottom on the card\'s bottom', () => {
    for (const height of [80, 120, 300, 2400]) {
      const prompts = [{ top: 500, height, card: 71 }];
      for (const rounding of [-1, -.5, 0, .5, 1]) {
        // Parked: the prompt's natural bottom at the pin line plus its card's height.
        const scrollTop = 500 + height - (PIN_LINE + 71) + rounding;
        expect(frame(scrollTop, prompts, 9000)[0].pinned).toBe(true);
      }
      // A few pixels earlier the prompt still shows below where the card would be, almost eased.
      const before = frame(500 + height - (PIN_LINE + 71) - 3, prompts, 9000)[0];
      expect(before.pinned).toBe(false);
      expect(before.ease).toBeGreaterThan(0);
      expect(before.ease).toBeLessThan(1);
    }
  });

  it('a prompt no taller than its card pins as it crosses the line, and one in its natural place never does', () => {
    const prompts = [{ top: 400, height: 40, card: 51.5 }];
    expect(frame(0, prompts, 5000)[0].pinned).toBe(false);
    expect(frame(390, prompts, 5000)[0].pinned).toBe(false);
    expect(frame(391, prompts, 5000)[0].pinned).toBe(true);
    expect(frame(2000, prompts, 5000)[0].pinned).toBe(true);
  });

  it('pushes the card off with the scroll as the next prompt arrives, keeping the push gap', () => {
    const prompts = [{ top: 100, height: 300, card: 71 }, { top: 1000, height: 60, card: 51.5 }];
    // The next prompt is far below: the card rests at the pin line.
    expect(frame(600, prompts, 4000)[0].card.top).toBe(PIN_LINE);
    // Its top, less the gap, reaches the card's bottom at scroll 1000 - 8 - 71 - 10.
    expect(frame(911, prompts, 4000)[0].card.top).toBe(PIN_LINE);
    expect(frame(921, prompts, 4000)[0].card.top).toBe(PIN_LINE - 10);
    expect(frame(921, prompts, 4000)[1].prompt.top - frame(921, prompts, 4000)[0].card.bottom).toBe(PUSH_GAP);
    // The latest prompt's rail runs to the end of the conversation: nothing pushes it.
    expect(frame(3000, prompts, 4000)[1].card.top).toBe(PIN_LINE);
  });
});

describe('rails and the card window', () => {
  it('runs a rail to just above the next prompt, or to the end of the conversation', () => {
    expect(railRest({ top: 100, bottom: 400 }, { top: 1000, bottom: 1060 }, 3000)).toBe(600 - PUSH_GAP);
    expect(railRest({ top: 100, bottom: 400 }, undefined, 3000)).toBe(2600);
    // Back-to-back prompts closer than the gap, and unusable numbers, give no reach at all.
    expect(railRest({ top: 100, bottom: 400 }, { top: 404, bottom: 460 }, 3000)).toBe(0);
    expect(railRest({ top: 100, bottom: 400 }, undefined, Number.NaN)).toBe(0);
    expect(railRest({ top: 100, bottom: Number.NaN }, undefined, 3000)).toBe(0);
  });

  it('finds the turn the pin line is in', () => {
    const tops = [40, 300, 301, 900, 2000];
    const at = (line: number) => currentTurn(tops.length, index => tops[index], line);
    expect(at(10)).toBe(-1);
    expect(at(40)).toBe(0);
    expect(at(299)).toBe(0);
    expect(at(301)).toBe(2);
    expect(at(5000)).toBe(4);
    expect(currentTurn(0, () => 0, 10)).toBe(-1);
  });

  it('keeps a card for the turn just left, the current turn and the next two', () => {
    expect(cardWindow(10, -1)).toEqual([0, 1]);
    expect(cardWindow(10, 0)).toEqual([0, 1, 2]);
    expect(cardWindow(10, 4)).toEqual([3, 4, 5, 6]);
    expect(cardWindow(10, 9)).toEqual([8, 9]);
    expect(cardWindow(1, 0)).toEqual([0]);
    expect(cardWindow(0, -1)).toEqual([]);
  });
});
