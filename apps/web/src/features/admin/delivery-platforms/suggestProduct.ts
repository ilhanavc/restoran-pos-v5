/** ADR-067 K10 — one choice in the menu: a product, or one of its portions. */
export interface MenuChoice {
  productId: string;
  variantId: string | null;
  label: string;
}

interface MenuProduct {
  id: string;
  name: string;
  variants: ReadonlyArray<{ id: string; name: string }>;
}

/** A product with portions is chosen by portion: the kitchen has to know which one. */
export function menuChoices(products: readonly MenuProduct[]): MenuChoice[] {
  return products
    .flatMap((p): MenuChoice[] =>
      p.variants.length === 0
        ? [{ productId: p.id, variantId: null, label: p.name }]
        : p.variants.map((v) => ({ productId: p.id, variantId: v.id, label: `${p.name}, ${v.name}` })),
    )
    .sort((a, b) => a.label.localeCompare(b.label, 'tr'));
}

/** "KIYMALI PİDE (Tam)" and "Kıymalı Pide, Tam" are the same words. */
export const wordsOf = (text: string): string[] => text.toLocaleLowerCase('tr-TR').split(/[^\p{L}\p{N}]+/u).filter((w) => w !== '');

/**
 * Only when the platform's name says everything our name says, and only one of ours fits best.
 * A guess is offered, never saved: a wrong link would cook the wrong food.
 */
export function suggestProduct(name: string, choices: readonly MenuChoice[]): MenuChoice | null {
  const said = new Set(wordsOf(name));
  let best: { choice: MenuChoice; size: number } | null = null;
  let isTied = false;
  for (const choice of choices) {
    const own = new Set(wordsOf(choice.label));
    if (own.size === 0 || ![...own].every((w) => said.has(w))) continue;
    if (best !== null && own.size === best.size) isTied = true;
    if (best === null || own.size > best.size) {
      best = { choice, size: own.size };
      isTied = false;
    }
  }
  return best === null || isTied ? null : best.choice;
}
