/**
 * What each page has asked for and still waits for. The app does such things one after the other,
 * and the one before can be an extension's command that itself waits for the person. Until its turn
 * has come, the page can take it back.
 */
export class WaitingRequests {
  private readonly takeBackOf = new Map<number, () => void>();

  /**
   * `enqueue` has to call `begin` before it does anything, once its turn has come. Null means that
   * the page took it back before that, so nothing was done.
   */
  add<T>(pageId: number, enqueue: (begin: () => void) => Promise<T>): Promise<T | null> {
    return new Promise((resolve, reject) => {
      let isTakenBack = false;
      const takeBack = () => {
        isTakenBack = true;
        resolve(null);
      };
      this.takeBackOf.set(pageId, takeBack);
      const begin = () => {
        // The page has its answer already, so nobody hears of this.
        if (isTakenBack) throw new Error("The page took this back before it began.");
        if (this.takeBackOf.get(pageId) === takeBack) this.takeBackOf.delete(pageId);
      };
      enqueue(begin).then(resolve, reject);
    });
  }

  /** Whether the page still waited for something, which now will not happen. */
  takeBack(pageId: number): boolean {
    const takeBack = this.takeBackOf.get(pageId);
    this.takeBackOf.delete(pageId);
    takeBack?.();
    return takeBack !== undefined;
  }
}
