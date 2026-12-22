import { describe, expect, it, vi } from "vitest";

import { type TokenResponse } from "@/lib/api/schemas";

import {
  REFRESH_LOCK,
  createRefreshCoordinator,
  type LockManagerLike,
  withRefreshLock,
} from "./refresh-coordinator";

const token = (value: string): TokenResponse => ({ access_token: value, expires_in: 600 });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A LockManager fake shared by "tabs": callbacks for one name run strictly one at a time. */
function sharedLocks(): LockManagerLike & { names: string[] } {
  let tail: Promise<unknown> = Promise.resolve();
  const names: string[] = [];
  return {
    names,
    request<T>(name: string, callback: () => Promise<T>) {
      names.push(name);
      const run = tail.then(callback, callback);
      tail = run.catch(() => undefined);
      return run;
    },
  };
}

describe("createRefreshCoordinator", () => {
  it("shares one in-flight refresh between concurrent callers in a tab", async () => {
    const pending = deferred<TokenResponse | null>();
    const rotate = vi.fn(() => pending.promise);
    const coordinator = createRefreshCoordinator(rotate, null);
    const first = coordinator.refresh();
    const second = coordinator.refresh();
    pending.resolve(token("a"));
    await expect(Promise.all([first, second])).resolves.toEqual([token("a"), token("a")]);
    expect(rotate).toHaveBeenCalledTimes(1);
  });

  it("starts a new refresh once the previous one settled, also after a failure", async () => {
    const rotate = vi
      .fn<() => Promise<TokenResponse | null>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(token("b"));
    const coordinator = createRefreshCoordinator(rotate, null);
    await expect(coordinator.refresh()).rejects.toThrow("offline");
    await expect(coordinator.refresh()).resolves.toEqual(token("b"));
    expect(rotate).toHaveBeenCalledTimes(2);
  });

  it("serialises refreshes across tabs with the aems-refresh Web Lock", async () => {
    const locks = sharedLocks();
    const order: string[] = [];
    let active = 0;
    const rotateFor = (tab: string) =>
      vi.fn(async () => {
        active += 1;
        expect(active).toBe(1); // never two rotations at once
        order.push(`${tab}:start`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`${tab}:end`);
        active -= 1;
        return token(tab);
      });
    const tabA = createRefreshCoordinator(rotateFor("A"), locks);
    const tabB = createRefreshCoordinator(rotateFor("B"), locks);
    const results = await Promise.all([tabA.refresh(), tabB.refresh()]);
    expect(results).toEqual([token("A"), token("B")]);
    expect(order).toEqual(["A:start", "A:end", "B:start", "B:end"]);
    expect(locks.names).toEqual([REFRESH_LOCK, REFRESH_LOCK]);
  });

  it("uses navigator.locks when the browser provides it", async () => {
    const request = vi.fn((_name: string, callback: () => Promise<unknown>) => callback());
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request } });
    try {
      await createRefreshCoordinator(async () => token("c")).refresh();
      expect(request).toHaveBeenCalledWith(REFRESH_LOCK, expect.any(Function));
    } finally {
      Reflect.deleteProperty(navigator, "locks");
    }
  });

  it("falls back to in-tab single-flight without Web Locks", async () => {
    expect("locks" in navigator).toBe(false);
    const rotate = vi.fn(async () => token("d"));
    await expect(createRefreshCoordinator(rotate).refresh()).resolves.toEqual(token("d"));
  });

  it("never shares an in-flight rotation with a newer session generation (FE1B-001)", async () => {
    const first = deferred<TokenResponse | null>();
    const rotate = vi
      .fn<() => Promise<TokenResponse | null>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(token("new"));
    const coordinator = createRefreshCoordinator(rotate, null);
    const old = coordinator.refresh(1);
    const sameGeneration = coordinator.refresh(1);
    const newer = coordinator.refresh(2);
    await expect(newer).resolves.toEqual(token("new"));
    first.resolve(token("old"));
    await expect(old).resolves.toEqual(token("old"));
    await expect(sameGeneration).resolves.toEqual(token("old"));
    expect(rotate).toHaveBeenCalledTimes(2);
  });
});

describe("withRefreshLock", () => {
  it("runs an operation (sign-in) strictly after a rotation another tab started", async () => {
    const locks = sharedLocks();
    const order: string[] = [];
    const rotation = deferred<TokenResponse | null>();
    const otherTab = createRefreshCoordinator(() => {
      order.push("rotation started");
      return rotation.promise.then((result) => {
        order.push("rotation done");
        return result;
      });
    }, locks);
    const rotating = otherTab.refresh();
    const signIn = withRefreshLock(async () => {
      order.push("sign-in");
      return "signed-in";
    }, locks);
    await Promise.resolve();
    expect(order).toEqual(["rotation started"]);
    rotation.resolve(token("old-session"));
    await expect(signIn).resolves.toBe("signed-in");
    await rotating;
    expect(order).toEqual(["rotation started", "rotation done", "sign-in"]);
    expect(locks.names).toEqual([REFRESH_LOCK, REFRESH_LOCK]);
  });

  it("runs the operation directly without Web Locks", async () => {
    await expect(withRefreshLock(async () => 42, null)).resolves.toBe(42);
  });
});
