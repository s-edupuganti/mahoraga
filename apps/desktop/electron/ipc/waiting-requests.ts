/**
 * What each page has asked for and still waits for. The app does such things one after the other,
 * and the one before can be an extension's command that itself waits for the person. Until its turn
 * has come, the page can take it back.
 */
export class WaitingRequests {
  /** The newest last. A page asks for the next one from a window in front of the one that waits. */
  private readonly takeBackOf = new Map<number, (() => void)[]>();

  /**
   * `enqueue` has to call `begin` before it does anything, once its turn has come. `isStillThere`
   * tells whether what asked is still on the screen then. Null means that it was not, or that the
   * page took it back before that, so nothing was done.
   */
  add<T>(
    pageId: number,
    isStillThere: () => boolean,
    enqueue: (begin: () => void) => Promise<T>,
  ): Promise<T | null> {
    return new Promise((resolve, reject) => {
      let isTakenBack = false;
      const takeBack = () => {
        isTakenBack = true;
        resolve(null);
      };
      this.takeBackOf.set(pageId, [...(this.takeBackOf.get(pageId) ?? []), takeBack]);
      const begin = () => {
        this.remove(pageId, takeBack);
        if (!isStillThere()) takeBack();
        // The page has its answer already, so nobody hears of this.
        if (isTakenBack) throw new Error("The page took this back before it began.");
      };
      enqueue(begin).then(resolve, reject);
    });
  }

  /** Whether the page still waited for something. The newest of that now will not happen. */
  takeBack(pageId: number): boolean {
    const takeBack = this.takeBackOf.get(pageId)?.at(-1);
    if (!takeBack) return false;
    this.remove(pageId, takeBack);
    takeBack();
    return true;
  }

  private remove(pageId: number, takeBack: () => void): void {
    const others = this.takeBackOf.get(pageId)?.filter((entry) => entry !== takeBack) ?? [];
    if (others.length > 0) this.takeBackOf.set(pageId, others);
    else this.takeBackOf.delete(pageId);
  }
}
