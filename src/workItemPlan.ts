import type { WorkItemPlan, WorkItemPlanConfirmation, WorkItemPlanStep } from './types';

/**
 * One mark per step. Not started: a dashed ring. On it now: a filled disc. Marked done
 * by its agent: a plain tick. Marked done and confirmed by someone else: the tick in a
 * green seal. A failed step keeps the plain tick and says what failed under its name.
 */
export type PlanStepMark = 'todo' | 'now' | 'done' | 'sealed';

export interface PlanStepView {
  readonly step: WorkItemPlanStep;
  /** The step's place in the plan, from 1. */
  readonly n: number;
  readonly mark: PlanStepMark;
  readonly current: boolean;
  /** What failed, for a failed step; shown in red under its name. */
  readonly failure: string | null;
  /** Confirmations by anyone other than the step's own agent. */
  readonly confirmations: readonly WorkItemPlanConfirmation[];
}

export type PlanRow =
  | { readonly kind: 'step'; readonly view: PlanStepView }
  /** A run of sealed steps folded into one row; `key` is its first step's id. */
  | { readonly kind: 'fold'; readonly key: string; readonly from: number; readonly to: number; readonly steps: readonly PlanStepView[] };

/** Plans this long fold their runs of sealed steps. */
export const PLAN_FOLD_MIN_STEPS = 50;
/** The shortest run of sealed steps that folds. */
export const PLAN_FOLD_MIN_RUN = 4;

/**
 * Whether a confirmation came from someone other than the step's own agent. An agent's
 * own note, file, verdict or fact never confirms its own step, whatever it says.
 */
export function confirmsIndependently(step: WorkItemPlanStep, confirmation: WorkItemPlanConfirmation): boolean {
  if (confirmation.bySession && step.updatedBySession && confirmation.bySession === step.updatedBySession) return false;
  if (confirmation.byYou && step.updatedByYou) return false;
  return true;
}

export function planStepViews(plan: WorkItemPlan): readonly PlanStepView[] {
  return plan.steps.map((step, index) => {
    const current = plan.currentStepId === step.id;
    const confirmations = step.status === 'done' ? step.confirmations.filter(row => confirmsIndependently(step, row)) : [];
    const mark: PlanStepMark = step.status === 'failed' ? 'done'
      : step.status === 'done' ? (confirmations.length ? 'sealed' : 'done')
      : current ? 'now' : 'todo';
    return { step, n: index + 1, mark, current, confirmations,
      failure: step.status === 'failed' ? step.failureReason?.trim() || 'Failed' : null };
  });
}

const folds = (view: PlanStepView) => view.mark === 'sealed' && !view.current && view.failure === null;

/**
 * The list as shown. In a plan of fifty steps or more, runs of sealed steps fold into
 * one row so that the few that need a look are not buried. Plain ticks, failures, the
 * current step and steps not started never fold. A fold the reader opened stays open.
 */
export function planRows(views: readonly PlanStepView[], unfolded: ReadonlySet<string>): readonly PlanRow[] {
  const rows: PlanRow[] = [];
  const foldable = views.length >= PLAN_FOLD_MIN_STEPS;
  for (let at = 0; at < views.length;) {
    let end = at;
    if (foldable && folds(views[at])) while (end + 1 < views.length && folds(views[end + 1])) end += 1;
    const run = views.slice(at, end + 1);
    if (run.length >= PLAN_FOLD_MIN_RUN && !unfolded.has(run[0].step.id)) {
      rows.push({ kind: 'fold', key: run[0].step.id, from: run[0].n, to: run[run.length - 1].n, steps: run });
    } else for (const view of run) rows.push({ kind: 'step', view });
    at = end + 1;
  }
  return rows;
}

/** The fold that hides a step, so it can be put back before the step is shown. */
export function foldHiding(rows: readonly PlanRow[], stepId: string): string | undefined {
  for (const row of rows) if (row.kind === 'fold' && row.steps.some(view => view.step.id === stepId)) return row.key;
  return undefined;
}

/** A step whose title has every word of a search, for opening the viewer at it. */
export function planStepMatching(plan: WorkItemPlan | undefined, query: string): WorkItemPlanStep | undefined {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!plan || !words.length) return undefined;
  return plan.steps.find(step => words.every(word => step.title.toLowerCase().includes(word)));
}
