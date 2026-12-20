/**
 * Monotonic `Date.now()` deadline tracker (zero `setTimeout` / `AbortSignal` usage).
 */

import type { Budget } from "./types";

export const DEFAULT_SOFT_BUDGET_MS = 15_000;
export const DEFAULT_PROBE_BUDGET_MS = 10_000;
export const DEFAULT_RESERVE_MS = 400;

export function createBudget(
  softBudgetMs: number = DEFAULT_SOFT_BUDGET_MS,
  nowMs: number = Date.now()
): Budget {
  const safeBudget = Number.isFinite(softBudgetMs) && softBudgetMs > 0
    ? softBudgetMs
    : DEFAULT_SOFT_BUDGET_MS;
  return {
    startedAtMs: nowMs,
    deadlineMs: nowMs + safeBudget,
    softBudgetMs: safeBudget,
  };
}

export function remainingMs(budget: Budget, nowMs: number = Date.now()): number {
  return Math.max(0, budget.deadlineMs - nowMs);
}

export function elapsedMs(budget: Budget, nowMs: number = Date.now()): number {
  return Math.max(0, nowMs - budget.startedAtMs);
}

export function hasBudget(
  budget: Budget,
  minRequiredMs: number = DEFAULT_RESERVE_MS,
  nowMs: number = Date.now()
): boolean {
  return remainingMs(budget, nowMs) >= minRequiredMs;
}
