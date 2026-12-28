import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatVisibleIds } from './activityPresentation';
import { stripProvenanceMarkup } from './displayText';
import type { WorkItemPlan, WorkItemPlanConfirmation } from './types';
import { foldHiding, planRows, planStepViews, type PlanStepMark, type PlanStepView } from './workItemPlan';
import { clockText } from './workItemTime';

const plain = (value: string): string => formatVisibleIds(stripProvenanceMarkup(value)).replace(/\s+/g, ' ').trim();

/** Names an agent by its session key once that is known; a key itself is never shown. */
export type PlanAgentName = (sessionKey: string) => string | undefined;

const MARK_WORDS: Readonly<Record<PlanStepMark | 'failed', string>> = {
  sealed: 'Done, and confirmed by someone else', done: 'Marked done', failed: 'Marked done, and failed',
  now: 'Working on it now', todo: 'Not started',
};

// A 24-point seal around the tick.
const SEAL = `M${Array.from({ length: 24 }, (_, at) => {
  const radius = at % 2 ? 9.5 : 11.3;
  const angle = at * Math.PI / 12;
  return `${(12 + radius * Math.sin(angle)).toFixed(2)} ${(12 - radius * Math.cos(angle)).toFixed(2)}`;
}).join('L')}Z`;

function Mark({ mark, failed = false, folded = false }: { readonly mark: PlanStepMark; readonly failed?: boolean; readonly folded?: boolean }) {
  const words = MARK_WORDS[failed ? 'failed' : mark];
  return <span className={`tb-chat-plan-mark${folded ? ' tb-chat-plan-mark-folded' : ''}`} data-mark={mark} role="img" aria-label={words} title={words}>
    {mark === 'sealed'
      ? <svg className="tb-chat-plan-seal" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d={SEAL} /><path d="M7.6 12.4l3 3 5.8-6.2" /></svg>
      : mark === 'done' ? <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
      : mark === 'now' ? <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M8.5 5.5v13l10.5-6.5z" /></svg>
      : null}
  </span>;
}

/** Who confirmed a step, in words; undefined when the Gateway verified it but keeps who private. */
function confirmer(row: WorkItemPlanConfirmation, name: PlanAgentName): string | undefined {
  if (row.bySession) return name(row.bySession) ?? 'another agent';
  if (row.byYou) return row.kind === 'decisionRequest' ? 'your reply' : 'you';
  if (row.byPerson) return row.kind === 'decisionRequest' ? 'a person’s reply' : 'another person';
  if (row.byProcess) return 'an automated check';
  return undefined;
}

const joinWords = (words: readonly string[]): string => words.length < 2 ? words.join('')
  : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;

function StepDetail({ view, planBy, name, now }: {
  readonly view: PlanStepView; readonly planBy: string; readonly name: PlanAgentName; readonly now: number;
}) {
  const { step } = view;
  const by = step.updatedByYou ? 'You' : step.updatedBySession ? name(step.updatedBySession) ?? 'The agent'
    : step.updatedByPerson ? 'Someone' : planBy;
  const at = step.updatedAt === null ? '' : ` at ${clockText(step.updatedAt, now)}`;
  let says: string;
  if (view.failure !== null) says = `${by} marked this step done${at}. It failed.`;
  else if (step.status === 'done') {
    const who = [...new Set(view.confirmations.flatMap(row => confirmer(row, name) ?? []))];
    says = `${by} marked this step done${at}. ${who.length ? `Confirmed by ${joinWords(who)}.`
      : view.confirmations.length ? 'Confirmed.' : 'Nobody else has confirmed it.'}`;
  } else if (view.current) says = by === 'You' ? 'You are on this step now.' : `${by} is on this step now.`;
  else says = planBy === 'You' ? 'You have not started this step.' : `${planBy} has not started this step.`;
  const notes = view.confirmations.filter(row => row.summary);
  return <div className="tb-chat-plan-detail">
    <p className="tb-chat-plan-says">{says}</p>
    {notes.length > 0 && <div className="tb-chat-plan-notes">
      {notes.map((row, at) => <blockquote key={at} className="tb-chat-plan-note">
        <p>{plain(row.summary!)}</p>
        <footer>{[confirmer(row, name)?.replace(/^./, letter => letter.toUpperCase()) ?? 'Confirmed',
          ...(row.at !== null ? [clockText(row.at, now)] : [])].join(' · ')}</footer>
      </blockquote>)}
    </div>}
  </div>;
}

/**
 * The plan as one column of steps, each one mark and the step's name. A step opens in
 * place to say who marked it and who confirmed it. Embedded and standalone alike.
 */
export function WorkItemPlanSteps({ plan, name, now, focusStep, onFocused }: {
  readonly plan: WorkItemPlan;
  readonly name: PlanAgentName;
  readonly now: number;
  /** A step to open and bring into view, as when the viewer is opened at a step. */
  readonly focusStep?: string;
  readonly onFocused?: () => void;
}) {
  const views = useMemo(() => planStepViews(plan), [plan]);
  const [open, setOpen] = useState<string | null>(null);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set());
  const rows = useMemo(() => planRows(views, unfolded), [views, unfolded]);
  const list = useRef<HTMLOListElement>(null);
  // The row touched does not move under the finger when its step opens or closes.
  const anchor = useRef<{ readonly id: string; readonly top: number }>(undefined);
  const scrolled = useRef(false);
  const planBy = plan.updatedByYou ? 'You' : plan.updatedBySession ? name(plan.updatedBySession) ?? 'The agent'
    : plan.updatedByPerson ? 'Someone' : 'The agent';

  useEffect(() => {
    if (!focusStep || !views.some(view => view.step.id === focusStep)) return;
    const fold = foldHiding(planRows(views, unfolded), focusStep);
    if (fold) setUnfolded(previous => new Set([...previous, fold]));
    setOpen(focusStep);
    scrolled.current = false;
    // Only the step named by this opening; later plan changes leave the reader where they are.
  }, [focusStep]);

  const rowOf = (id: string) => list.current?.querySelector<HTMLElement>(`[data-plan-step="${CSS.escape(id)}"]`) ?? null;
  useLayoutEffect(() => {
    const saved = anchor.current;
    anchor.current = undefined;
    if (saved) {
      const row = rowOf(saved.id);
      const box = row?.closest<HTMLElement>('[data-plan-scroll]');
      if (row && box) box.scrollTop += row.getBoundingClientRect().top - saved.top;
      return;
    }
    if (scrolled.current) return;
    // Opened at a step: that step at the top. Opened plainly: the current step in view.
    const target = focusStep && open === focusStep ? focusStep : !focusStep ? plan.currentStepId : null;
    const row = target ? rowOf(target) : null;
    if (!row) return;
    scrolled.current = true;
    row.scrollIntoView({ block: focusStep ? 'start' : 'nearest' });
    if (focusStep) onFocused?.();
  });

  const toggle = (id: string, element: HTMLElement) => {
    anchor.current = { id, top: element.getBoundingClientRect().top };
    setOpen(previous => previous === id ? null : id);
  };

  const stepRow = (view: PlanStepView, inRun: boolean) => {
    const expanded = open === view.step.id;
    return <li key={view.step.id} className={`tb-chat-plan-step${expanded ? ' tb-chat-plan-step-open' : ''}`}
      data-plan-step={view.step.id} data-mark={view.mark} data-current={view.current || undefined}
      data-failed={view.failure !== null || undefined} data-run={inRun || undefined}>
      <button type="button" className="tb-chat-plan-row" aria-expanded={expanded}
        onClick={event => toggle(view.step.id, event.currentTarget)}>
        <Mark mark={view.mark} failed={view.failure !== null} />
        <span className="tb-chat-plan-name">{plain(view.step.title) || 'Untitled step'}
          {view.failure !== null && <span className="tb-chat-plan-failure">{plain(view.failure)}</span>}</span>
      </button>
      {expanded && <StepDetail view={view} planBy={planBy} name={name} now={now} />}
    </li>;
  };

  if (!views.length) return <p className="tb-chat-work-box">This plan has no steps yet.</p>;
  return <div className="tb-chat-plan">
    <p className="tb-chat-plan-by">{planBy === 'You' ? 'Your plan' : planBy === 'The agent' ? 'The agent’s plan' : `${planBy}’s plan`}</p>
    <ol ref={list} className="tb-chat-plan-steps" aria-label="Steps">
      {rows.flatMap(row => {
        if (row.kind === 'step') return [stepRow(row.view, false)];
        const count = row.steps.length;
        const fold = <li key={`fold-${row.key}`} className={`tb-chat-plan-fold${row.open ? ' tb-chat-plan-fold-open' : ''}`}>
          <button type="button" className="tb-chat-plan-row" aria-expanded={row.open}
            aria-label={`${count} steps, each marked done and confirmed by someone else. ${row.open ? 'Hide' : 'Show'} these steps.`}
            onClick={() => setUnfolded(previous => {
              const next = new Set(previous);
              if (row.open) next.delete(row.key); else next.add(row.key);
              return next;
            })}>
            <Mark mark="sealed" folded />
            <span className="tb-chat-plan-name">{count} confirmed steps
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M7 10l5 5 5-5" /></svg></span>
          </button>
        </li>;
        return row.open ? [fold, ...row.steps.map(view => stepRow(view, true))] : [fold];
      })}
    </ol>
  </div>;
}
