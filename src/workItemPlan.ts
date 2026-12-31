import type { WorkItemPlan, WorkItemPlanConfirmation, WorkItemPlanStep, WorkItemStepWitness, WorkItemWitnessUnavailable } from './types';

/**
 * One mark per step. Not started: a dashed ring. In progress: a filled disc, on every step
 * the plan records as in progress. Marked done by its agent: a plain tick. Marked done and confirmed by someone else: the tick in a
 * green seal. A failed step keeps the plain tick and says what failed under its name.
 *
 * A step that says what would prove it is sealed only while it is marked done and the Gateway
 * says all of that evidence is satisfied. Its confirmations never seal it.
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
  /** The Gateway's confirmations of a done step; any one seals it. None on a step that asks for evidence. */
  readonly confirmations: readonly WorkItemPlanConfirmation[];
  /** The evidence for a step that asks for it, apart from its report; absent on any other step. */
  readonly witness?: WorkItemStepWitness | WorkItemWitnessUnavailable;
}

export type PlanRow =
  | { readonly kind: 'step'; readonly view: PlanStepView }
  /**
   * A run of sealed steps as one row; `key` is its first step's id. Closed, the row stands
   * for them; open, they follow it, and the row closes them again.
   */
  | { readonly kind: 'fold'; readonly key: string; readonly open: boolean; readonly steps: readonly PlanStepView[] };

/** Plans this long fold their runs of sealed steps. */
export const PLAN_FOLD_MIN_STEPS = 50;
/** The shortest run of sealed steps that folds: any consecutive run. */
export const PLAN_FOLD_MIN_RUN = 2;

export function planStepViews(plan: WorkItemPlan): readonly PlanStepView[] {
  return plan.steps.map((step, index) => {
    const current = plan.currentStepIds.includes(step.id);
    // The Gateway projects only confirmations that qualify: an agent's own note, file, verdict
    // or fact on its own step is never among them. Any one earns a done step its seal.
    const { witness } = step;
    const confirmations = step.status === 'done' && !witness ? step.confirmations : [];
    // Evidence that cannot be read, or that is anything but satisfied, never seals a step.
    const sealed = witness ? !('unavailable' in witness) && witness.state === 'satisfied' : confirmations.length > 0;
    const mark: PlanStepMark = step.status === 'failed' ? 'done'
      : step.status === 'done' ? (sealed ? 'sealed' : 'done')
      : current ? 'now' : 'todo';
    return { step, n: index + 1, mark, current, confirmations, ...(witness ? { witness } : {}),
      failure: step.status === 'failed' ? step.failureReason?.trim() || 'Failed' : null };
  });
}

const folds = (view: PlanStepView) => view.mark === 'sealed' && !view.current && view.failure === null;

/**
 * The list as shown. In a plan of fifty steps or more, runs of sealed steps fold into
 * one row so that the few that need a look are not buried. Plain ticks, failures, the
 * current step and steps not started never fold. A fold the reader opened stays open
 * until the reader closes it.
 */
export function planRows(views: readonly PlanStepView[], unfolded: ReadonlySet<string>): readonly PlanRow[] {
  const rows: PlanRow[] = [];
  const foldable = views.length >= PLAN_FOLD_MIN_STEPS;
  for (let at = 0; at < views.length;) {
    let end = at;
    if (foldable && folds(views[at])) while (end + 1 < views.length && folds(views[end + 1])) end += 1;
    const run = views.slice(at, end + 1);
    if (run.length >= PLAN_FOLD_MIN_RUN) {
      rows.push({ kind: 'fold', key: run[0].step.id, open: unfolded.has(run[0].step.id), steps: run });
    } else for (const view of run) rows.push({ kind: 'step', view });
    at = end + 1;
  }
  return rows;
}

/** The fold that hides a step, so it can be put back before the step is shown. */
export function foldHiding(rows: readonly PlanRow[], stepId: string): string | undefined {
  for (const row of rows) if (row.kind === 'fold' && !row.open && row.steps.some(view => view.step.id === stepId)) return row.key;
  return undefined;
}

/** A step whose title has every word of a search, for opening the viewer at it. */
export function planStepMatching(plan: WorkItemPlan | undefined, query: string): WorkItemPlanStep | undefined {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!plan || !words.length) return undefined;
  return plan.steps.find(step => words.every(word => step.title.toLowerCase().includes(word)));
}
