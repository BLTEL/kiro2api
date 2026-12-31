import { describe, expect, it } from 'vitest';
import { ObserveQueue } from '../src/observe-queue.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('ObserveQueue', () => {
  it('runs at most the configured number of workers and queues the rest', async () => {
    const queue = new ObserveQueue({ workers: 2, capacity: 10 });
    const gates = [deferred(), deferred(), deferred(), deferred()];
    let finished = 0;
    for (const gate of gates) {
      expect(
        queue.enqueue(() =>
          gate.promise.then(() => {
            finished++;
          }),
        ),
      ).toBe(true);
    }
    expect(queue.active).toBe(2);
    expect(queue.pending).toBe(2);
    for (const gate of gates) gate.resolve();
    await waitFor(() => finished === 4);
    expect(queue.active).toBe(0);
    expect(queue.pending).toBe(0);
  });

  it('returns false when the waiting queue is full', async () => {
    const queue = new ObserveQueue({ workers: 1, capacity: 2 });
    const gates = [deferred(), deferred(), deferred()];
    let finished = 0;
    for (const gate of gates) {
      expect(
        queue.enqueue(() =>
          gate.promise.then(() => {
            finished++;
          }),
        ),
      ).toBe(true);
    }
    expect(queue.active).toBe(1);
    expect(queue.pending).toBe(2);
    expect(queue.enqueue(async () => {})).toBe(false);
    for (const gate of gates) gate.resolve();
    await waitFor(() => finished === 3);
  });

  it('a rejected task is logged and does not stop later tasks', async () => {
    const warnings: object[] = [];
    const queue = new ObserveQueue({
      workers: 1,
      capacity: 10,
      logger: {
        info: () => {},
        warn: (obj) => warnings.push(obj),
        error: () => {},
      },
    });
    let secondRan = false;
    queue.enqueue(async () => {
      throw new Error('boom');
    });
    queue.enqueue(async () => {
      secondRan = true;
    });
    await waitFor(() => secondRan);
    expect(warnings.some((w) => (w as { reason?: string }).reason === 'observe_task_failed')).toBe(
      true,
    );
  });
});
