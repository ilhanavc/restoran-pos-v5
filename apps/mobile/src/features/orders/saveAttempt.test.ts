import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/errors';
import {
  isAmbiguousSaveFailure,
  isMissingRequiredOption,
  linesChangedAfterSave,
  linesLeftAfterSave,
  resolveSaveAttempt,
  type SaveAttempt,
} from './saveAttempt';

/**
 * ADR-013 Amendment 7 K4 — OrderScreen (mobile) cart rule: the attempt key AND
 * the lines it carries are pinned until success; on success only those lines
 * leave the cart, lines added meanwhile wait for the next save (new key).
 */

interface Line {
  rowId: string;
}
const line = (rowId: string): Line => ({ rowId });

function keys(...values: string[]): () => string {
  let i = 0;
  return () => {
    const v = values[i];
    i += 1;
    if (v === undefined) throw new Error('no more keys');
    return v;
  };
}

describe('mobile save attempt (Amd7 K4)', () => {
  it('failed save → line added → retry: same key, only the first lines; the new line stays for a NEW key', () => {
    const generate = keys('k1', 'k2');
    const first = resolveSaveAttempt<Line>(null, [line('a')], generate);
    // failure: pending stays; user adds "x"
    const retry = resolveSaveAttempt<Line>(first, [line('a'), line('x')], generate);
    expect(retry.key).toBe('k1');
    expect(retry.lines.map((l) => l.rowId)).toEqual(['a']);
    // success: only "a" leaves the cart
    const left = linesLeftAfterSave([line('a'), line('x')], retry);
    expect(left.map((l) => l.rowId)).toEqual(['x']);
    // next save (pending cleared) → new key, only "x"
    const next = resolveSaveAttempt<Line>(null, left, generate);
    expect(next.key).toBe('k2');
    expect(next.lines.map((l) => l.rowId)).toEqual(['x']);
  });

  it('pending attempt whose lines were all removed is dropped', () => {
    const pending: SaveAttempt<Line> = { key: 'k1', lines: [line('a')] };
    const attempt = resolveSaveAttempt<Line>(pending, [line('y')], keys('k2'));
    expect(attempt.key).toBe('k2');
  });

  it('network / 5xx failures are ambiguous (keep the attempt); domain rejections are not', () => {
    expect(isAmbiguousSaveFailure(new ApiError('NETWORK_ERROR'))).toBe(true);
    expect(isAmbiguousSaveFailure(new ApiError('INTERNAL_ERROR'))).toBe(true);
    expect(isAmbiguousSaveFailure(new ApiError('HTTP_502'))).toBe(true);
    expect(isAmbiguousSaveFailure(new Error('boom'))).toBe(true);
    expect(isAmbiguousSaveFailure(new ApiError('PRODUCT_NOT_FOUND'))).toBe(false);
    expect(isAmbiguousSaveFailure(new ApiError('HTTP_409'))).toBe(false);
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

/** Audit N-135 — shown as a connection problem before. */
it('recognises the refusal for a missing required choice', () => {
  expect(isMissingRequiredOption(new ApiError('MISSING_REQUIRED_ATTRIBUTE'))).toBe(true);
  expect(isMissingRequiredOption(new ApiError('HTTP_500'))).toBe(false);
  expect(isMissingRequiredOption(new Error('x'))).toBe(false);
});
