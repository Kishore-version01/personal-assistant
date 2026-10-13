/**
 * In-process async mutex to serialize OS-mutating scheduler operations
 * and reconciliation passes.
 */
export class SchedulerLock {
  private queue: Array<() => void> = [];
  private locked: boolean = false;

  /**
   * Acquires the lock, returning a release callback.
   */
  public acquire(): Promise<() => void> {
    if (!this.locked) {
      this.locked = true;
      let released = false;
      return Promise.resolve(() => {
        if (!released) {
          released = true;
          this.release();
        }
      });
    }

    return new Promise<() => void>((resolve) => {
      this.queue.push(() => {
        let released = false;
        resolve(() => {
          if (!released) {
            released = true;
            this.release();
          }
        });
      });
    });
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.locked = false;
    }
  }

  /**
   * Runs an async function within the lock.
   * Ensures the lock is released even if the function rejects.
   */
  public async runWithLock<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  public isLocked(): boolean {
    return this.locked;
  }

  public getQueueLength(): number {
    return this.queue.length;
  }

  /**
   * Resets the lock state for testing.
   */
  public resetForTesting(): void {
    this.locked = false;
    this.queue = [];
  }
}

/**
 * Shared singleton instance used across LocalNotificationScheduler and ReminderReconciliationService.
 */
export const schedulerLock = new SchedulerLock();

/**
 * Test helper to reset the shared lock instance so hung or failed tests do not poison subsequent tests.
 */
export function resetSchedulerLockForTesting(): void {
  schedulerLock.resetForTesting();
}
