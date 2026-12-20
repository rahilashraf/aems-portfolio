/**
 * R1b cross-tab identity: every tab shares the browser's one refresh cookie, so after user Y signs
 * in in tab B, tab A (user X) rotates Y's cookie on its next refresh. Tab A must verify the
 * rotated token's user with the server and, on a mismatch, adopt nothing, drop X's token, cached
 * data and organization hint, and leave without touching Y's session (no logout, no broadcast).
 */
import { QueryClient } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { SessionGate } from "@/components/session/session-gate";
import { apiRequest } from "@/lib/api/http";
import { type User } from "@/lib/api/schemas";
import { LAST_ORGANIZATION_KEY } from "@/lib/org/last-organization";
import { ORG_A, USER } from "@/test/fixtures";
import { problem, refreshHandler, setCsrfCookie, setupApiServer } from "@/test/api";

import { SessionProvider, useSession } from "./session";
import { SESSION_CHANNEL } from "./session-channel";
import { tokenStore } from "./token-store";

const router = { replace: vi.fn(), push: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const server = setupApiServer();

/** User X is USER; user Y is another account. Tokens "x-…" are X's, "y-…" are Y's. */
const OTHER: User = {
  ...USER,
  id: "3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f",
  email: "grace@example.org",
  full_name: "Grace Hopper",
};

function bearer(request: Request): string | null {
  return request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
}

/** GET /auth/me/ answers for whichever user the bearer token belongs to. */
function meEndpoint() {
  const seen: (string | null)[] = [];
  let hold: Promise<void> | null = null;
  const handler = http.get("/api/v1/auth/me/", async ({ request }) => {
    const token = bearer(request);
    seen.push(token);
    if (hold) await hold;
    if (token?.startsWith("x-")) return HttpResponse.json(USER);
    if (token?.startsWith("y-")) return HttpResponse.json(OTHER);
    return problem(401, "not_authenticated");
  });
  return {
    handler,
    seen,
    holdNext() {
      let release!: () => void;
      hold = new Promise((resolve) => {
        release = () => {
          hold = null;
          resolve();
        };
      });
      return release;
    },
  };
}

/**
 * An application endpoint: the first token has expired (401); any later one is served. The 401s
 * are answered together once `expired` requests carry the first token (concurrent callers).
 */
function dataEndpoint(expired = 1) {
  const seen: (string | null)[] = [];
  let arrived!: () => void;
  const allArrived = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const handler = http.get("/api/v1/things/", async ({ request }) => {
    const token = bearer(request);
    seen.push(token);
    if (seen.filter((value) => value === "x-1").length >= expired) arrived();
    if (token === "x-1") {
      await allArrived;
      return problem(401, "token_not_valid");
    }
    return HttpResponse.json({ owner: token?.startsWith("y-") ? "Y" : "X" });
  });
  return { handler, seen };
}

function logoutEndpoint() {
  const calls = { count: 0 };
  const handler = http.post("/api/v1/auth/logout/", () => {
    calls.count += 1;
    return new HttpResponse(null, { status: 204 });
  });
  return { handler, calls };
}

/** Records what this tab announces to the others. */
function listenToOtherTabs() {
  const messages: unknown[] = [];
  const channel = new BroadcastChannel(SESSION_CHANNEL);
  channel.addEventListener("message", (event) => messages.push(event.data));
  return { messages, close: () => channel.close() };
}

const thingSchema = z.object({ owner: z.string() });

function Probe() {
  const { state } = useSession();
  const [result, setResult] = useState("idle");
  const load = () =>
    apiRequest("/things/", { schema: thingSchema }).then(
      (data) => setResult(`data:${data.owner}`),
      (error: unknown) => setResult(`error:${(error as Error).name}`),
    );
  return (
    <>
      <p data-testid="status">
        {state.status}
        {state.status === "unauthenticated" ? `:${state.reason}` : ""}
        {state.status === "authenticated" ? `:${state.user.full_name}` : ""}
      </p>
      <p data-testid="result">{result}</p>
      <button type="button" onClick={() => void load()}>
        Load
      </button>
      <button type="button" onClick={() => void Promise.all([load(), load(), load()])}>
        Load three
      </button>
    </>
  );
}

function renderTab(queryClient = new QueryClient()) {
  render(
    <SessionProvider queryClient={queryClient}>
      <Probe />
      <SessionGate>
        <p>application</p>
      </SessionGate>
    </SessionProvider>,
  );
  return queryClient;
}

async function signedInAsX(queryClient: QueryClient) {
  await waitFor(() =>
    expect(screen.getByTestId("status")).toHaveTextContent("authenticated:Ada Lovelace"),
  );
  // X's cached account and organization data, and X's organization hint.
  queryClient.setQueryData(["organizations", "membership", ORG_A], { organization: "X's school" });
  window.localStorage.setItem(LAST_ORGANIZATION_KEY, ORG_A);
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

beforeEach(() => {
  router.replace.mockReset();
  tokenStore.clear();
  window.localStorage.clear();
  setCsrfCookie();
});

describe("session identity binding (R1b cross-tab identity)", () => {
  it("keeps a same-user rotation: the new token is verified, then adopted", async () => {
    const refresh = refreshHandler(["x-1", "x-2"]);
    const me = meEndpoint();
    const data = dataEndpoint();
    server.use(refresh.handler, me.handler, data.handler);
    const queryClient = renderTab();
    await signedInAsX(queryClient);

    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    await waitFor(() => expect(screen.getByTestId("result")).toHaveTextContent("data:X"));

    expect(refresh.calls.count).toBe(2);
    expect(me.seen).toEqual(["x-1", "x-2"]); // bootstrap, then the rotation's verification
    expect(data.seen).toEqual(["x-1", "x-2"]);
    expect(tokenStore.get()?.value).toBe("x-2");
    expect(screen.getByTestId("status")).toHaveTextContent("authenticated:Ada Lovelace");
    expect(queryClient.getQueryData(["organizations", "membership", ORG_A])).toBeDefined();
    expect(window.localStorage.getItem(LAST_ORGANIZATION_KEY)).toBe(ORG_A);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("shares one rotation and one verification between concurrent callers", async () => {
    const refresh = refreshHandler(["x-1", "x-2"]);
    const me = meEndpoint();
    const data = dataEndpoint(3);
    server.use(refresh.handler, me.handler, data.handler);
    await signedInAsX(renderTab());

    await userEvent.click(screen.getByRole("button", { name: "Load three" }));
    await waitFor(() => expect(screen.getByTestId("result")).toHaveTextContent("data:X"));
    await settle();

    expect(refresh.calls.count).toBe(2);
    expect(me.seen).toEqual(["x-1", "x-2"]);
    expect(tokenStore.get()?.value).toBe("x-2");
  });

  it("never adopts another user's session: X's tab leaves and keeps nothing of X", async () => {
    // Y signed in in another tab, so the browser's refresh cookie now rotates into Y's token.
    const refresh = refreshHandler(["x-1", "y-1"]);
    const me = meEndpoint();
    const data = dataEndpoint();
    const logout = logoutEndpoint();
    server.use(refresh.handler, me.handler, data.handler, logout.handler);
    const otherTabs = listenToOtherTabs();
    const queryClient = renderTab();
    await signedInAsX(queryClient);

    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/signed-out"));
    await waitFor(() => expect(screen.getByTestId("result")).toHaveTextContent(/^error:/));
    await settle();

    // Y's token was checked with the server and discarded, never used for application data.
    expect(me.seen).toEqual(["x-1", "y-1"]);
    expect(data.seen).toEqual(["x-1"]);
    expect(tokenStore.get()).toBeNull();
    // The tab is not Y: it is signed out, with nothing of X left to show.
    expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:switched$/);
    expect(screen.queryByText("application")).not.toBeInTheDocument();
    expect(screen.queryByText(/Grace Hopper/)).not.toBeInTheDocument();
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
    expect(window.localStorage.getItem(LAST_ORGANIZATION_KEY)).toBeNull();
    // Y's session is left alone: no sign-out request and no "session ended" for the other tabs.
    expect(logout.calls.count).toBe(0);
    expect(otherTabs.messages).toEqual([]);
    // And the ended tab makes no further refresh.
    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    await settle();
    expect(refresh.calls.count).toBe(2);
    otherTabs.close();
  });

  it("discards a verified token when the session ends while it is being verified", async () => {
    const refresh = refreshHandler(["x-1", "x-2"]);
    const me = meEndpoint();
    const data = dataEndpoint();
    server.use(refresh.handler, me.handler, data.handler);
    await signedInAsX(renderTab());
    const release = me.holdNext();

    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    await waitFor(() => expect(me.seen).toEqual(["x-1", "x-2"]));
    // Signed out in another tab while this tab's verification is in flight.
    const otherTab = new BroadcastChannel(SESSION_CHANNEL);
    otherTab.postMessage({ type: "session-ended", reason: "signed-out" });
    await waitFor(() =>
      expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:signed-out$/),
    );
    release();
    await settle();

    expect(tokenStore.get()).toBeNull();
    expect(data.seen).toEqual(["x-1"]);
    expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:signed-out$/);
    otherTab.close();
  });

  it("ends the session when the rotated token is rejected at once", async () => {
    const refresh = refreshHandler(["x-1", "revoked-1"]);
    const me = meEndpoint();
    const data = dataEndpoint();
    server.use(refresh.handler, me.handler, data.handler);
    const otherTabs = listenToOtherTabs();
    await signedInAsX(renderTab());

    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    await waitFor(() =>
      expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:expired$/),
    );
    expect(tokenStore.get()).toBeNull();
    await waitFor(() =>
      expect(otherTabs.messages).toEqual([{ type: "session-ended", reason: "expired" }]),
    );
    otherTabs.close();
  });

  it("ends the session when the refresh is refused (revoked)", async () => {
    const refresh = refreshHandler(["x-1", ""]);
    const me = meEndpoint();
    const data = dataEndpoint();
    server.use(refresh.handler, me.handler, data.handler);
    await signedInAsX(renderTab());

    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    await waitFor(() =>
      expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:expired$/),
    );
    expect(me.seen).toEqual(["x-1"]); // nothing to verify
    expect(tokenStore.get()).toBeNull();
  });

  it("adopts nothing and stays signed in when the verification cannot reach the API", async () => {
    const refresh = refreshHandler(["x-1", "x-2"]);
    const data = dataEndpoint();
    let failVerification = true;
    server.use(
      refresh.handler,
      data.handler,
      http.get("/api/v1/auth/me/", ({ request }) =>
        bearer(request) === "x-2" && failVerification
          ? HttpResponse.error()
          : HttpResponse.json(USER),
      ),
    );
    await signedInAsX(renderTab());

    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    await waitFor(() =>
      expect(screen.getByTestId("result")).toHaveTextContent("error:NetworkError"),
    );
    expect(tokenStore.get()?.value).not.toBe("x-2");
    expect(data.seen).toEqual(["x-1"]);
    expect(screen.getByTestId("status")).toHaveTextContent("authenticated:Ada Lovelace");
    failVerification = false;
  });
});
