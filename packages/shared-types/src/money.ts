import { z } from 'zod';

export const MoneyCentsSchema = z.number().int().nonnegative();
export type MoneyCents = z.infer<typeof MoneyCentsSchema>;

/** May be negative, e.g. net revenue of a day with more refunds than sales (ADR-063). */
export const SignedCentsSchema = z.number().int();
export type SignedCents = z.infer<typeof SignedCentsSchema>;

export const PositiveCentsSchema = z.number().int().positive();
export type PositiveCents = z.infer<typeof PositiveCentsSchema>;
