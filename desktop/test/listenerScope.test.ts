import { describe, expect, it, vi } from "vitest";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { createListenerScope } from "../src/lib/listenerScope";

/** A listen() call whose promise resolves only when the test says so, the way
 *  Tauri's resolves after a round trip to Rust. */
function pendingListen<T>() {
  let handler: ((payload: T) => void) | undefined;
  let resolve!: (unlisten: UnlistenFn) => void;
  const unlisten = vi.fn(() => {
    handler = undefined;
  });
  const listen = (next: (payload: T) => void) => {
    handler = next;
    return new Promise<UnlistenFn>((done) => {
      resolve = done;
    });
  };
  return {
    listen,
    unlisten,
    resolve: () => resolve(unlisten),
    emit: (payload: T) => handler?.(payload),
  };
}

describe("listener scope", () => {
  it("removes listeners that resolved before cleanup", async () => {
    const scope = createListenerScope();
    const first = pendingListen<string>();
    const second = pendingListen<string>();
    const kept = [
      scope.add(first.listen(scope.guard(() => {}))),
      scope.add(second.listen(scope.guard(() => {}))),
    ];
    first.resolve();
    second.resolve();
    await expect(Promise.all(kept)).resolves.toEqual([true, true]);
    expect(first.unlisten).not.toHaveBeenCalled();

    scope.dispose();
    expect(first.unlisten).toHaveBeenCalledTimes(1);
    expect(second.unlisten).toHaveBeenCalledTimes(1);
  });

  it("removes a listener at once when its listen call resolves after cleanup", async () => {
    const scope = createListenerScope();
    const late = pendingListen<string>();
    const kept = scope.add(late.listen(scope.guard(() => {})));

    scope.dispose();
    expect(late.unlisten).not.toHaveBeenCalled();
    late.resolve();
    await expect(kept).resolves.toBe(false);
    expect(late.unlisten).toHaveBeenCalledTimes(1);

    scope.dispose();
    expect(late.unlisten).toHaveBeenCalledTimes(1);
  });

  it("never runs a handler after cleanup, even before its listen call resolves", async () => {
    const scope = createListenerScope();
    const events = pendingListen<string>();
    const handler = vi.fn();
    const kept = scope.add(events.listen(scope.guard(handler)));

    events.emit("before resolve");
    expect(handler).toHaveBeenCalledWith("before resolve");

    scope.dispose();
    events.emit("after cleanup");
    expect(handler).toHaveBeenCalledTimes(1);

    events.resolve();
    await kept;
    events.emit("after late unlisten");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("reports disposal", () => {
    const scope = createListenerScope();
    expect(scope.disposed).toBe(false);
    scope.dispose();
    expect(scope.disposed).toBe(true);
  });
});
