import { isWorkItemId } from './workItemId';

/**
 * Work item IDs the loaded messages mention, most recently mentioned first. Messages
 * come oldest first; IDs within one message keep the order they are written in.
 * Tokens are found the way message links find them.
 */
export function mentionedWorkItems(messages: readonly string[]): readonly string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = messages[index];
    if (!text.includes('wi_')) continue;
    for (const match of text.matchAll(/[A-Za-z0-9_-]+/g)) {
      const token = match[0];
      if (!isWorkItemId(token) || seen.has(token)) continue;
      seen.add(token);
      ids.push(token);
    }
  }
  return ids;
}

/** Mentioned pills first, most recent mention first; every other pill keeps its place in the existing order. */
export function orderByMention<T extends { readonly id: string }>(pills: readonly T[], mentioned: readonly string[]): readonly T[] {
  if (!mentioned.length) return pills;
  const byId = new Map(pills.map((pill) => [pill.id, pill]));
  const first = mentioned.flatMap((id) => byId.get(id) ?? []);
  if (!first.length) return pills;
  const moved = new Set(first.map((pill) => pill.id));
  return [...first, ...pills.filter((pill) => !moved.has(pill.id))];
}
