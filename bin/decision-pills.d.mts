interface DecisionRow { status: string; raiserSessionKey?: string; raiserId?: string }
export const decisionPillColor: Readonly<{ token: string; light: string; dark: string }>;
export function isOpenDecisionPill(row: { status: string }): boolean;
export function decisionRaiser(row: DecisionRow): string | undefined;
export function isUserDecision(row: DecisionRow & {kind: string; expecterSessionKey?: string; expecterUserId?: string}, principalKey: string, sessionKey?: string): boolean;
export function inDecisionAgentTree(sessionKey: string, raiser: string | undefined,
  readAgent: (key: string) => Promise<{currentParent?: unknown; spawnedBy?: unknown} | undefined>): Promise<boolean>;
export function inDecisionScope(sessionKey: string, row: DecisionRow, global: boolean | undefined,
  filed: () => Promise<boolean | undefined>, tree: () => Promise<boolean | undefined>): Promise<boolean>;
export function decisionAgentAncestors(raiser: string | undefined,
  readAgent: (key: string) => Promise<{currentParent?: unknown; spawnedBy?: unknown} | undefined>): AsyncGenerator<string>;
