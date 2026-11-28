// Activity can change without changing the work item's rowVersion. Order
// observations by when their requests start, even when replies arrive reversed.
let generation = 0;

export function nextWorkItemActivityGeneration(): number {
  return ++generation;
}
