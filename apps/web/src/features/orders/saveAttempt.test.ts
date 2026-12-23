import { describe, expect, it } from 'vitest';
import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios';
import {
  isDefiniteRejection,
  linesChangedAfterSave,
  linesLeftAfterSave,
  resolveSaveAttempt,
  type SaveAttempt,
} from './saveAttempt';

/** ADR-013 Amendment 7 K4 — attempt-fixed key + pinned cart snapshot. */

interface Line {
  rowId: string;
  qty: number;
}

const line = (rowId: string, qty = 1): Line => ({ rowId, qty });

function keys(...values: string[]): () => string {
  let i = 0;
  return () => {
    const v = values[i];
    i += 1;
    if (v === undefined) throw new Error('no more keys');
    return v;
  };
}

function httpError(status: number): AxiosError {
  const response = {
    data: {},
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
  } as AxiosResponse;
  return new AxiosError('fail', 'ERR_BAD_RESPONSE', response.config, null, response);
}

describe('resolveSaveAttempt', () => {
  it('first attempt: new key + snapshot of the current cart', () => {
    const attempt = resolveSaveAttempt<Line>(null, [line('a'), line('b')], keys('k1'));
    expect(attempt.key).toBe('k1');
    expect(attempt.lines.map((l) => l.rowId)).toEqual(['a', 'b']);
  });

  it('retry after a failure: SAME key and SAME lines even if a line was added', () => {
    const first = resolveSaveAttempt<Line>(null, [line('a')], keys('k1'));
    const retry = resolveSaveAttempt<Line>(first, [line('a'), line('x')], keys('k2'));
    expect(retry.key).toBe('k1');
    expect(retry.lines.map((l) => l.rowId)).toEqual(['a']);
  });

  it('after success (pending cleared) the next save gets a NEW key', () => {
    const generate = keys('k1', 'k2');
    resolveSaveAttempt<Line>(null, [line('a')], generate);
    const next = resolveSaveAttempt<Line>(null, [line('x')], generate);
    expect(next.key).toBe('k2');
    expect(next.lines.map((l) => l.rowId)).toEqual(['x']);
  });

  it('pending attempt whose lines were all removed from the cart is dropped', () => {
    const pending: SaveAttempt<Line> = { key: 'k1', lines: [line('a')] };
    const attempt = resolveSaveAttempt<Line>(pending, [line('y')], keys('k2'));
    expect(attempt.key).toBe('k2');
    expect(attempt.lines.map((l) => l.rowId)).toEqual(['y']);
  });
});

describe('linesLeftAfterSave', () => {
  it('only the lines the attempt sent leave the cart', () => {
    const attempt: SaveAttempt<Line> = { key: 'k1', lines: [line('a'), line('b')] };
    const left = linesLeftAfterSave([line('a'), line('b'), line('x')], attempt);
    expect(left.map((l) => l.rowId)).toEqual(['x']);
  });
});

describe('isDefiniteRejection', () => {
  it('4xx → definite (nothing written), 5xx / network → ambiguous', () => {
    expect(isDefiniteRejection(httpError(409))).toBe(true);
    expect(isDefiniteRejection(httpError(503))).toBe(false);
    expect(isDefiniteRejection(new AxiosError('Network Error', 'ERR_NETWORK'))).toBe(false);
    expect(isDefiniteRejection(new Error('boom'))).toBe(false);
  });
});

describe('linesChangedAfterSave (ADR-013 Amd7 K5)', () => {
  interface QtyLine {
    rowId: string;
    quantity: number;
  }
  const a: QtyLine = { rowId: 'a', quantity: 1 };
  const b: QtyLine = { rowId: 'b', quantity: 1 };
  const attempt: SaveAttempt<QtyLine> = { key: 'k1', lines: [a, b] };

  it('untouched lines (even as new objects) and lines added later do not count', () => {
    expect(linesChangedAfterSave([{ ...a }, b, { rowId: 'c', quantity: 3 }], attempt)).toEqual([]);
  });

  it('an edited line and a removed line were not saved as the user sees them', () => {
    expect(linesChangedAfterSave([{ ...a, quantity: 2 }], attempt)).toEqual([a, b]);
  });
});
