// A trapped instance cannot safely service another reader in this isolate.
const trapped = new WeakSet<object>();
export const siftTrapped = (sift: object): boolean => trapped.has(sift);
export function markSiftTrapped(sift: object): void {
  trapped.add(sift);
}
