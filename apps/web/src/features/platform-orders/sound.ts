import { useSyncExternalStore } from 'react';

/**
 * ADR-067 Amd2 item 3 — "Uyarı": three short beeps, chosen by the product owner on
 * 2026-12-28. Made by the browser, there is no file. A browser plays nothing until the page
 * has been touched once; while that keeps it silent, `useSoundBlocked` says so.
 */
export const RING_EVERY_MS = 3_000;
const FREQUENCY = 988;
const VOLUME = 0.3;
const BEEP_S = 0.15;

let context: AudioContext | null = null;
let blocked = false;
const listeners = new Set<() => void>();

function setBlocked(value: boolean): void {
  if (blocked === value) return;
  blocked = value;
  listeners.forEach((notify) => notify());
}

function schedule(ctx: AudioContext, count: number): void {
  for (let i = 0; i < count; i += 1) {
    const at = ctx.currentTime + i * 0.22;
    const tone = ctx.createOscillator();
    const gain = ctx.createGain();
    tone.type = 'square';
    tone.frequency.value = FREQUENCY;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(VOLUME, at + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + BEEP_S);
    tone.connect(gain);
    gain.connect(ctx.destination);
    tone.start(at);
    tone.stop(at + BEEP_S + 0.05);
  }
}

/** Three beeps ask for an answer, one only tells. Never throws: the screen works without sound. */
export function beep(count: 1 | 3): void {
  if (typeof AudioContext === 'undefined') {
    setBlocked(true);
    return;
  }
  context ??= new AudioContext();
  const ctx = context;
  if (ctx.state === 'running') {
    setBlocked(false);
    schedule(ctx, count);
    return;
  }
  // Without a touch `resume()` stays pending; the state after a moment is what counts.
  void ctx.resume().catch(() => undefined);
  setTimeout(() => {
    const running = ctx.state === 'running';
    setBlocked(!running);
    if (running) schedule(ctx, count);
  }, 150);
}

/** Called from a click or a key: the moment a browser allows sound. */
export function unlockSound(): void {
  if (context === null) {
    if (!blocked || typeof AudioContext === 'undefined') return;
    context = new AudioContext();
  }
  if (context.state === 'running') setBlocked(false);
  else void context.resume().then(() => setBlocked(false), () => undefined);
}

export function useSoundBlocked(): boolean {
  return useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    () => blocked,
  );
}
