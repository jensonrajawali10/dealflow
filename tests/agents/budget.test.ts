import { expect, it } from 'vitest';
import { RequestBudget } from '../../src/agents/budget';

it('reports the requests left, never below zero', () => {
  const budget = new RequestBudget(3, 1);
  expect(budget.remaining).toBe(2);
  budget.add({ inputTokens: 1, outputTokens: 1 });
  expect(budget.remaining).toBe(1);
  budget.add({ inputTokens: 1, outputTokens: 1 });
  budget.add({ inputTokens: 1, outputTokens: 1 });
  expect(budget.remaining).toBe(0);
  expect(new RequestBudget(2, 5).remaining).toBe(0);
});
