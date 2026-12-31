import type { PluginLogger } from '@kiro2claude/plugin-api';

/**
 * Background queue for observe-mode moderation calls: 1000 waiting tasks and
 * 4 concurrent workers. The request path never waits on it; when the queue is
 * full `enqueue` returns false and the caller records `skip:queue_full`.
 */

export const OBSERVE_QUEUE_CAPACITY = 1_000;
export const OBSERVE_QUEUE_WORKERS = 4;

export interface ObserveQueueOptions {
  readonly capacity?: number;
  readonly workers?: number;
  readonly logger?: PluginLogger;
}

export class ObserveQueue {
  readonly #queue: Array<() => Promise<void>> = [];
  readonly #capacity: number;
  readonly #workers: number;
  readonly #logger: PluginLogger | undefined;
  #active = 0;

  constructor(options: ObserveQueueOptions = {}) {
    this.#capacity = options.capacity ?? OBSERVE_QUEUE_CAPACITY;
    this.#workers = Math.max(1, options.workers ?? OBSERVE_QUEUE_WORKERS);
    this.#logger = options.logger;
  }

  /** Waiting tasks (not counting the ones currently running). */
  get pending(): number {
    return this.#queue.length;
  }

  /** Tasks currently running. */
  get active(): number {
    return this.#active;
  }

  enqueue(task: () => Promise<void>): boolean {
    if (this.#queue.length >= this.#capacity) return false;
    this.#queue.push(task);
    this.#pump();
    return true;
  }

  #pump(): void {
    while (this.#active < this.#workers && this.#queue.length > 0) {
      const task = this.#queue.shift();
      if (task === undefined) break;
      this.#active++;
      void Promise.resolve()
        .then(task)
        .catch(() => {
          this.#logger?.warn(
            { reason: 'observe_task_failed' },
            'plugin-security-audit: background audit task failed',
          );
        })
        .finally(() => {
          this.#active--;
          this.#pump();
        });
    }
  }
}
