import { describe, expect, it } from 'vitest';
import { menuChoices, suggestProduct } from './suggestProduct';

const choices = menuChoices([
  { id: 'kiymali', name: 'Kıymalı Pide', variants: [{ id: 'tam', name: 'Tam' }, { id: 'yarim', name: 'Yarım' }] },
  { id: 'ayran', name: 'Ayran', variants: [] },
  { id: 'buyuk', name: 'Büyük Ayran', variants: [] },
  { id: 'kasarli', name: 'Kaşarlı Pide', variants: [] },
  { id: 'kiymalikasarli', name: 'Kıymalı Kaşarlı Pide', variants: [] },
  { id: 'cay1', name: 'Çay', variants: [] },
  { id: 'cay2', name: 'ÇAY', variants: [] },
]);
const suggest = (name: string): string | null => suggestProduct(name, choices)?.label ?? null;

describe('suggestProduct (ADR-067 K10)', () => {
  it.each([
    ['KIYMALI PİDE (Tam)', 'Kıymalı Pide, Tam'],
    ['Tam Kıymalı Pide', 'Kıymalı Pide, Tam'],
    ['Ayran 30 cl', 'Ayran'],
    ['Büyük Ayran', 'Büyük Ayran'],
    ['Kıymalı Kaşarlı Pide', 'Kıymalı Kaşarlı Pide'],
  ])('%s → %s', (name, label) => expect(suggest(name)).toBe(label));

  it.each([
    ['which portion is not said', 'Kıymalı Pide'],
    ['nothing alike', "2'li Fırsat Menüsü"],
    ['two of ours have the same name', 'Çay'],
    ['part of a word is no word', 'Ayranlı Çorba'],
    ['no words at all', '***'],
  ])('%s: no guess', (_why, name) => expect(suggest(name)).toBeNull());
});
