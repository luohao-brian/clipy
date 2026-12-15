import type { UnlistenFn } from "@tauri-apps/api/event";

/**
 * The event listeners one React effect run registers, so its cleanup can
 * drop all of them.
 *
 * A Tauri `listen()` call resolves with its unlisten function later, and an
 * event can reach the handler before that promise resolves. If the effect has
 * already cleaned up by then (the window unmounted, or Strict Mode ran the
 * effect twice), the listener would stay registered for good and its handler
 * would keep setting state on an unmounted component. `add` unlistens a late
 * listener the moment it resolves, and `guard` keeps a handler from running
 * once the scope is disposed.
 */
export interface ListenerScope {
  /** True once `dispose` has run. */
  readonly disposed: boolean;
  /** Wraps a handler so it does nothing after `dispose`. */
  guard<A extends unknown[]>(handler: (...args: A) => void): (...args: A) => void;
  /** Takes the promise a listen call returns. Resolves true when the
   *  listener is kept, or false when the scope was already disposed and the
   *  listener has been removed again. */
  add(pending: Promise<UnlistenFn>): Promise<boolean>;
  /** Removes every listener added so far and any that resolve later. */
  dispose(): void;
}

export function createListenerScope(): ListenerScope {
  let disposed = false;
  const unlisteners: UnlistenFn[] = [];
  return {
    get disposed() {
      return disposed;
    },
    guard(handler) {
      return (...args) => {
        if (!disposed) handler(...args);
      };
    },
    add(pending) {
      return pending.then((unlisten) => {
        if (disposed) {
          unlisten();
          return false;
        }
        unlisteners.push(unlisten);
        return true;
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const unlisten of unlisteners.splice(0)) unlisten();
    },
  };
}
