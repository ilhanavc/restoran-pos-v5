import { useRef, type PointerEvent } from 'react';

/** Long enough to end a tap or a double click that was meant for what had been there before. */
export const SETTLE_MS = 800;

/**
 * These windows come by themselves, under a finger that is typing an order. Until `shown` has
 * been on the screen for a moment, a press on it is not meant for it. Returns whether it is.
 */
export function usePressGuard(shown: string): () => boolean {
  const since = useRef({ shown, at: Date.now() });
  if (since.current.shown !== shown) since.current = { shown, at: Date.now() };
  return () => Date.now() - since.current.at >= SETTLE_MS;
}

/**
 * An open dialog switches off everything outside it, and a press there closes it. An order
 * cannot wait for the payment window: with `pointer-events-auto` it stays usable, and the
 * dialog does not hear of the press.
 */
export const ABOVE_DIALOGS = {
  onPointerDown: (event: PointerEvent): void => event.stopPropagation(),
} as const;
