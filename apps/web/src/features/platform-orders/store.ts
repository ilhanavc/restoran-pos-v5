import { create } from 'zustand';

/**
 * Every route brings its own copy of the watcher, so what has to survive a change of page
 * lives here: the folded window, the alerts that were heard, and the answers under way.
 */
interface PlatformOrdersState {
  minimized: boolean;
  setMinimized: (minimized: boolean) => void;
  /** `id:kind` of the warnings that have made their sound. */
  heard: ReadonlySet<string>;
  /** Orders the platform had not answered yet the last time we looked. */
  underWay: ReadonlyMap<string, 'accepting' | 'rejecting'>;
  remember: (next: Partial<Pick<PlatformOrdersState, 'heard' | 'underWay'>>) => void;
}

export const usePlatformOrdersStore = create<PlatformOrdersState>((set) => ({
  minimized: false,
  setMinimized: (minimized) => set({ minimized }),
  heard: new Set(),
  underWay: new Map(),
  remember: (next) => set(next),
}));
