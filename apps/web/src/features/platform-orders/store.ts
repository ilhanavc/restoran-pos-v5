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
  /** The page shows the warnings itself. The order page has no such place. */
  hasBanner: boolean;
  /** Orders the platform had not answered yet the last time we looked. */
  underWay: ReadonlyMap<string, 'accepting' | 'rejecting'>;
  remember: (next: Partial<Pick<PlatformOrdersState, 'heard' | 'underWay' | 'hasBanner'>>) => void;
}

export const usePlatformOrdersStore = create<PlatformOrdersState>((set) => ({
  minimized: false,
  setMinimized: (minimized) => set({ minimized }),
  heard: new Set(),
  hasBanner: false,
  underWay: new Map(),
  remember: (next) => set(next),
}));
