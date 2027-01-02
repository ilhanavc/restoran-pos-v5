import { describe, expect, it } from 'vitest';
import { isWorkingTime, nextMorning, type WorkingHour } from './working-hours.js';

const hour = (dayOfWeek: string, openingTime: string, closingTime: string): WorkingHour => ({ dayOfWeek, openingTime, closingTime });
/** 2026-12-30 is a Wednesday; Turkey is three hours ahead of UTC. */
const at = (day: number, time: string): Date => new Date(`2026-12-${String(day)}T${time}:00+03:00`);

describe('isWorkingTime (ADR-067 Amd10)', () => {
  const lunch = [hour('WEDNESDAY', '11:30:00', '19:00:00')];
  it.each([
    ['11:29', false],
    ['11:30', true],
    ['18:59', true],
    ['19:00', false],
  ])('an ordinary day at %s → %s', (time, open) => {
    expect(isWorkingTime(lunch, at(30, time))).toBe(open);
  });

  it('a day that is not on the list is closed, and so is an empty list', () => {
    expect(isWorkingTime(lunch, at(31, '12:00'))).toBe(false);
    expect(isWorkingTime([], at(30, '12:00'))).toBe(false);
  });

  it('a night in two entries has no hole at midnight (the example of the documentation)', () => {
    const night = [hour('WEDNESDAY', '11:00:00', '23:59:00'), hour('THURSDAY', '00:00:00', '02:30:00')];
    expect(['23:59'].map((t) => isWorkingTime(night, at(30, t)))).toEqual([true]);
    expect(['00:00', '02:29', '02:30'].map((t) => isWorkingTime(night, at(31, t)))).toEqual([true, true, false]);
  });

  it('a night in one entry goes on into the next day', () => {
    const night = [hour('WEDNESDAY', '18:00:00', '02:00:00')];
    expect([isWorkingTime(night, at(30, '01:00')), isWorkingTime(night, at(30, '19:00')), isWorkingTime(night, at(31, '01:59')), isWorkingTime(night, at(31, '02:00'))]).toEqual([
      false, true, true, false,
    ]);
    expect(isWorkingTime([hour('WEDNESDAY', '18:00:00', '00:00:00')], at(30, '23:59'))).toBe(true);
  });

  it('hours it cannot read are an error, not "closed"', () => {
    expect(() => isWorkingTime([hour('ÇARŞAMBA', '11:00:00', '12:00:00')], at(30, '12:00'))).toThrow(RangeError);
    expect(() => isWorkingTime([hour('WEDNESDAY', '11.00', '12:00:00')], at(30, '12:00'))).toThrow(RangeError);
  });
});

describe('nextMorning (ADR-067 Amd11)', () => {
  it.each([
    ['in the evening', '2027-01-02T19:30:15+03:00', '2027-01-03T05:00:00+03:00'],
    ['after midnight it is the same day', '2027-01-03T02:10:00+03:00', '2027-01-03T05:00:00+03:00'],
    ['at five sharp it is the day after', '2027-01-03T05:00:00+03:00', '2027-01-04T05:00:00+03:00'],
    ['over the end of a year', '2026-12-31T22:00:00+03:00', '2027-01-01T05:00:00+03:00'],
  ])('%s', (_name, at, morning) => {
    expect(nextMorning(new Date(at)).toISOString()).toBe(new Date(morning).toISOString());
  });
});
