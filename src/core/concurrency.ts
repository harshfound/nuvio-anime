/**
 * Bounded async worker pool with guaranteed full settlement.
 *
 * QuickJS runs in-process on Nuvio clients; every spawned branch must settle
 * before `getStreams` returns to prevent dangling promises.
 */

import { hasBudget } from "./budget";
import type { Budget } from "./types";

export const MAX_PROVIDER_CONCURRENCY = 4;

export interface RunBoundedOptions {
  readonly concurrency?: number;
  readonly budget?: Budget;
  readonly minRemainingMs?: number;
}

export async function runBounded<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<R>,
  options: RunBoundedOptions = {}
): Promise<Array<PromiseSettledResult<R>>> {
  if (items.length === 0) return [];

  const requested = options.concurrency ?? 3;
  const limit = Math.max(1, Math.min(MAX_PROVIDER_CONCURRENCY, Math.floor(requested), items.length));
  const minRemainingMs = options.minRemainingMs ?? 400;
  const results: Array<PromiseSettledResult<R> | undefined> = new Array(items.length);

  let nextIndex = 0;

  const runSlot = async (): Promise<void> => {
    while (true) {
      if (options.budget && !hasBudget(options.budget, minRemainingMs)) {
        break;
      }
      const current = nextIndex;
      if (current >= items.length) break;
      nextIndex += 1;

      const item = items[current] as T;
      try {
        const value = await worker(item, current);
        results[current] = { status: "fulfilled", value };
      } catch (reason) {
        results[current] = { status: "rejected", reason };
      }
    }
  };

  const workers: Array<Promise<void>> = [];
  for (let i = 0; i < limit; i += 1) {
    workers.push(runSlot());
  }

  await Promise.allSettled(workers);

  const settled: Array<PromiseSettledResult<R>> = [];
  for (const entry of results) {
    if (entry !== undefined) settled.push(entry);
  }
  return settled;
}
