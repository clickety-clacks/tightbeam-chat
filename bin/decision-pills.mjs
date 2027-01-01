// Shared by Chat's decision transport and the Tuner projection.
export const decisionPillColor = Object.freeze({ token: 'accent', light: '#A3553E', dark: '#E07A5F' });
export const isOpenDecisionPill = row => row.status === 'open';
export const decisionRaiser = row => row?.raiserSessionKey ??
  (typeof row?.raiserId === 'string' && row.raiserId.startsWith('session:') ? row.raiserId.slice(8) : undefined);
export function isUserDecision(row, principalKey, sessionKey) {
  const mine = row && (row.kind === 'operator' || row.kind === 'statute' ||
    (row.kind === 'agent' && !row.expecterSessionKey?.trim() && row.expecterUserId === principalKey));
  return Boolean(mine && (!sessionKey || decisionRaiser(row) === sessionKey));
}
export async function inDecisionAgentTree(sessionKey, raiser, readAgent) {
  const visited = new Set();
  let key = raiser;
  while (key && !visited.has(key)) {
    if (key === sessionKey) return true;
    visited.add(key);
    const item = await readAgent(key);
    // Only real graph edges count; topologyParent may synthesize a Main edge.
    const parent = item && ('currentParent' in item ? item.currentParent : item.spawnedBy);
    key = typeof parent === 'string' && parent.trim() ? parent : undefined;
  }
  return false;
}
export async function inDecisionScope(sessionKey, row, global, filed, tree) {
  if (!isOpenDecisionPill(row) || !global || decisionRaiser(row) === sessionKey) return true;
  let unavailable = false;
  try { if (await filed()) return true; } catch { unavailable = true; }
  try { if (await tree()) return true; } catch { unavailable = true; }
  if (unavailable) throw new Error('Could not confirm decision request scope.');
  return false;
}
