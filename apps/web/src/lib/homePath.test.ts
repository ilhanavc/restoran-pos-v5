import { expect, it } from 'vitest';
import { homePathFor } from './homePath';

it('sends only report readers to the dashboard', () => {
  expect(homePathFor('admin')).toBe('/dashboard');
  expect(homePathFor('cashier')).toBe('/dashboard');
  expect(homePathFor('waiter')).toBe('/tables');
  expect(homePathFor('kitchen')).toBe('/kds');
  expect(homePathFor(undefined)).toBe('/dashboard');
});
