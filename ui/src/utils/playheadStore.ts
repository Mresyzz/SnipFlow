export type PlayheadSource = "video" | "seek" | "reset";

export type PlayheadListener = (time: number, source: PlayheadSource) => void;

export interface PlayheadStore {
  get: () => number;
  set: (time: number, source?: PlayheadSource) => void;
  subscribe: (listener: PlayheadListener) => () => void;
}

export function createPlayheadStore(initial: number = 0): PlayheadStore {
  let current = Number.isFinite(initial) && initial >= 0 ? initial : 0;
  const listeners = new Set<PlayheadListener>();

  return {
    get() {
      return current;
    },
    set(time: number, source: PlayheadSource = "seek") {
      const next = Number.isFinite(time) && time >= 0 ? time : 0;
      if (Math.abs(next - current) < 1e-6 && source !== "reset") {
        return;
      }
      current = next;
      for (const listener of listeners) {
        listener(current, source);
      }
    },
    subscribe(listener: PlayheadListener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
