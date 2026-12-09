/** What a vscode.CancellationToken offers, so this file does not need vscode (and a test can import it). */
export interface Cancellation {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}

export const CANCELLED = Symbol('cancelled');

/**
 * Waits for `task`, or gives up as soon as the user cancels. The task cannot be stopped from here, so it is left to finish on its
 * own (its failure, if any, is dropped): what the caller gets is the answer to the cancel, not a wait for a server that never replies.
 */
export function untilCancelled<T>(task: Promise<T>, token: Cancellation): Promise<T | typeof CANCELLED> {
  if (token.isCancellationRequested) {
    task.catch(() => {});
    return Promise.resolve(CANCELLED);
  }
  return new Promise((resolve, reject) => {
    const subscription = token.onCancellationRequested(() => {
      subscription.dispose();
      resolve(CANCELLED);
    });
    task.then(
      (value) => {
        subscription.dispose();
        resolve(value);
      },
      (err) => {
        subscription.dispose();
        reject(err);
      },
    );
  });
}
