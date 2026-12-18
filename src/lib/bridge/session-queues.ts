/**
 * One queue per key (workspaces §5.1): the tasks of a key run one after another in the order they were
 * added, and a task that never ends holds up only its own key. A key's entry is gone once its queue is empty.
 */
export class KeyedQueue {
  private readonly tails = new Map<string, Promise<void>>();

  /** Runs `task` after every task already added under `key`. A task that throws does not hold up the ones behind it. */
  add(key: string, task: () => Promise<void>): Promise<void> {
    const before = this.tails.get(key) ?? Promise.resolve();
    const done = before.then(task).catch(() => undefined);
    this.tails.set(key, done);
    void done.then(() => {
      if (this.tails.get(key) === done) this.tails.delete(key);
    });
    return done;
  }

  /** How many keys have tasks running or waiting. */
  get size(): number {
    return this.tails.size;
  }
}
