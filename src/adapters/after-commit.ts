/** Hands `transaction` an `afterCommit`, and runs what that collected when the transaction has committed. */
export async function withAfterCommit<T>(transaction: (afterCommit: (work: () => void) => void) => Promise<T>): Promise<T> {
  const collected: (() => void)[] = [];
  const result = await transaction((work) => void collected.push(work));
  for (const work of collected) work();
  return result;
}
