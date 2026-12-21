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
import { StrictMode, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { SessionGate } from "@/components/session/session-gate";
import { apiRequest } from "@/lib/api/http";
import { type User } from "@/lib/api/schemas";
import { LAST_ORGANIZATION_KEY } from "@/lib/org/last-organization";
import { ORG_A, USER } from "@/test/fixtures";
import { problem, refreshHandler, setCsrfCookie, setupApiServer } from "@/test/api";

import { clearExpectedSignIn, expectedSignIn, expectSignIn } from "./expected-sign-in";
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

function logoutEndpoint(fail = false) {
  const calls = { count: 0, bearers: [] as (string | null)[], csrf: [] as (string | null)[] };
  const handler = http.post("/api/v1/auth/logout/", ({ request }) => {
    calls.count += 1;
    calls.bearers.push(bearer(request));
    calls.csrf.push(request.headers.get("x-csrftoken"));
    if (fail) return HttpResponse.error();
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
  const { state, signOut } = useSession();
  const [result, setResult] = useState("idle");
  const [signedOut, setSignedOut] = useState("idle");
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
      <p data-testid="sign-out">{signedOut}</p>
      <button
        type="button"
        onClick={() =>
          void signOut().then(
            () => setSignedOut("done"),
            (error: unknown) => setSignedOut(`error:${(error as Error).name}`),
          )
        }
      >
        Sign out
      </button>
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
  clearExpectedSignIn();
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
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/signed-out?reason=switched"));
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

/**
 * M1: the browser's one refresh cookie may belong to user Y by the time X signs out in tab A. Sign-
 * out must revoke only X's sessions (by bearer token), never Y's, and must not announce an end to
 * Y's tabs; X's tab must keep nothing usable.
 */
describe("sign-out with a shared refresh cookie (M1)", () => {
  it("same user: verifies the cookie, revokes by bearer only, clears it and ends every tab", async () => {
    // Bootstrap x-1; the sign-out's check rotates to x-2; the final refresh is rejected.
    const refresh = refreshHandler(["x-1", "x-2", ""]);
    const me = meEndpoint();
    const logout = logoutEndpoint();
    server.use(refresh.handler, me.handler, logout.handler);
    const otherTabs = listenToOtherTabs();
    const queryClient = renderTab();
    await signedInAsX(queryClient);

    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(screen.getByTestId("sign-out")).toHaveTextContent("done"));

    expect(me.seen).toEqual(["x-1", "x-2"]);
    expect(logout.calls.bearers).toEqual(["x-2", "x-1"]);
    expect(logout.calls.csrf).toEqual([null, null]);
    expect(refresh.calls.count).toBe(3);
    expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:signed-out$/);
    expect(tokenStore.get()).toBeNull();
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
    expect(window.localStorage.getItem(LAST_ORGANIZATION_KEY)).toBeNull();
    await waitFor(() =>
      expect(otherTabs.messages).toEqual([{ type: "session-ended", reason: "signed-out" }]),
    );
    otherTabs.close();
  });

  it("the cookie is Y's: revokes only X's session, leaves Y's alone and tells no other tab", async () => {
    const refresh = refreshHandler(["x-1", "y-1"]);
    const me = meEndpoint();
    const logout = logoutEndpoint();
    server.use(refresh.handler, me.handler, logout.handler);
    const otherTabs = listenToOtherTabs();
    const queryClient = renderTab();
    await signedInAsX(queryClient);

    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(screen.getByTestId("sign-out")).toHaveTextContent("done"));
    await settle();

    // Y's token was only verified; the only revocation is X's own, by X's token.
    expect(me.seen).toEqual(["x-1", "y-1"]);
    expect(logout.calls.bearers).toEqual(["x-1"]);
    // No clearing refresh either: Y's cookie stays as it is.
    expect(refresh.calls.count).toBe(2);
    expect(otherTabs.messages).toEqual([]);
    // X's tab keeps nothing: no token, no cached data, not Y.
    expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:signed-out$/);
    expect(screen.queryByText(/Grace Hopper/)).not.toBeInTheDocument();
    expect(tokenStore.get()).toBeNull();
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
    otherTabs.close();
  });

  it("the cookie's session has expired or there is none: revokes X's own session and ends every tab", async () => {
    const refresh = refreshHandler(["x-1", ""]);
    const me = meEndpoint();
    const logout = logoutEndpoint();
    server.use(refresh.handler, me.handler, logout.handler);
    const otherTabs = listenToOtherTabs();
    await signedInAsX(renderTab());

    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(screen.getByTestId("sign-out")).toHaveTextContent("done"));

    expect(logout.calls.bearers).toEqual(["x-1"]);
    expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:signed-out$/);
    await waitFor(() =>
      expect(otherTabs.messages).toEqual([{ type: "session-ended", reason: "signed-out" }]),
    );
    otherTabs.close();
  });

  it("waits for a renewal and its identity check under way, then signs out after it", async () => {
    const refresh = refreshHandler(["x-1", "x-2", "x-3", ""]);
    const me = meEndpoint();
    const data = dataEndpoint();
    const logout = logoutEndpoint();
    server.use(refresh.handler, me.handler, data.handler, logout.handler);
    await signedInAsX(renderTab());
    const release = me.holdNext();

    // A request's 401 starts a renewal; its identity check (x-2) is held.
    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    await waitFor(() => expect(me.seen).toEqual(["x-1", "x-2"]));
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await settle();
    // Nothing is checked or revoked while the renewal is unfinished: no rotation races it.
    expect(refresh.calls.count).toBe(2);
    expect(logout.calls.count).toBe(0);

    release();
    await waitFor(() => expect(screen.getByTestId("sign-out")).toHaveTextContent("done"));
    expect(refresh.calls.count).toBe(4);
    expect(me.seen).toEqual(["x-1", "x-2", "x-3"]);
    expect(logout.calls.bearers).toEqual(["x-3", "x-2"]);
    expect(tokenStore.get()).toBeNull();
  });

  it("does nothing more when the renewal under way finds the cookie is Y's", async () => {
    const refresh = refreshHandler(["x-1", "y-1"]);
    const me = meEndpoint();
    const data = dataEndpoint();
    const logout = logoutEndpoint();
    server.use(refresh.handler, me.handler, data.handler, logout.handler);
    const otherTabs = listenToOtherTabs();
    await signedInAsX(renderTab());
    const release = me.holdNext();

    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    await waitFor(() => expect(me.seen).toEqual(["x-1", "y-1"]));
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    release();
    await waitFor(() => expect(screen.getByTestId("sign-out")).toHaveTextContent("done"));
    await settle();

    // The renewal already left the tab (switched); the sign-out touches nothing of Y's.
    expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:switched$/);
    expect(refresh.calls.count).toBe(2);
    expect(logout.calls.count).toBe(0);
    expect(otherTabs.messages).toEqual([]);
    otherTabs.close();
  });

  it("stays signed in, with renewal, when the revocation fails", async () => {
    const refresh = refreshHandler(["x-1", "x-2"]);
    const me = meEndpoint();
    const logout = logoutEndpoint(true);
    server.use(refresh.handler, me.handler, logout.handler);
    const otherTabs = listenToOtherTabs();
    const queryClient = renderTab();
    await signedInAsX(queryClient);

    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() =>
      expect(screen.getByTestId("sign-out")).toHaveTextContent("error:NetworkError"),
    );
    expect(screen.getByTestId("status")).toHaveTextContent("authenticated:Ada Lovelace");
    expect(tokenStore.get()?.value).toBe("x-1");
    expect(queryClient.getQueryData(["organizations", "membership", ORG_A])).toBeDefined();
    expect(otherTabs.messages).toEqual([]);
    otherTabs.close();
  });
});

/** Counts every render of the protected content, so a test can prove it never appeared. */
const protectedRender = vi.fn();
function ProtectedContent() {
  protectedRender();
  return <p>application</p>;
}

function renderAfterSignIn(queryClient = new QueryClient(), strict = false) {
  protectedRender.mockClear();
  const tree = (
    <SessionProvider queryClient={queryClient}>
      <Probe />
      <SessionGate>
        <ProtectedContent />
      </SessionGate>
    </SessionProvider>
  );
  const view = render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return { queryClient, view };
}

describe("the session restored right after a sign-in in this tab (L7)", () => {
  it("is published when it belongs to the user who signed in", async () => {
    expectSignIn(USER.id);
    const refresh = refreshHandler(["x-1"]);
    const me = meEndpoint();
    server.use(refresh.handler, me.handler);
    renderAfterSignIn();

    await waitFor(() =>
      expect(screen.getByTestId("status")).toHaveTextContent("authenticated:Ada Lovelace"),
    );
    expect(screen.getByText("application")).toBeInTheDocument();
    expect(me.seen).toEqual(["x-1"]);
    expect(expectedSignIn()).toBeNull(); // used up
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("is refused when another account's sign-in replaced the cookie first", async () => {
    // X signed in in this tab; Y then signed in in another tab, so the cookie restores Y.
    expectSignIn(USER.id);
    const refresh = refreshHandler(["y-1"]);
    const me = meEndpoint();
    const data = dataEndpoint();
    const logout = logoutEndpoint();
    server.use(refresh.handler, me.handler, data.handler, logout.handler);
    window.localStorage.setItem(LAST_ORGANIZATION_KEY, ORG_A);
    const otherTabs = listenToOtherTabs();
    const { queryClient } = renderAfterSignIn();

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/signed-out?reason=switched"));
    await settle();
    expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:switched$/);
    // Y's session was only identified, never published, shown or cached here.
    expect(protectedRender).not.toHaveBeenCalled();
    expect(screen.queryByText(/Grace Hopper/)).not.toBeInTheDocument();
    expect(me.seen).toEqual(["y-1"]);
    expect(data.seen).toEqual([]);
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
    expect(tokenStore.get()).toBeNull();
    expect(window.localStorage.getItem(LAST_ORGANIZATION_KEY)).toBeNull();
    // Y's session goes on in Y's tabs: nothing revoked, nothing announced.
    expect(logout.calls.count).toBe(0);
    expect(otherTabs.messages).toEqual([]);
    expect(expectedSignIn()).toBeNull();
    // The refused tab makes no further refresh.
    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    await settle();
    expect(refresh.calls.count).toBe(1);
    otherTabs.close();
  });

  it("shows nothing protected while the identity is being checked", async () => {
    expectSignIn(USER.id);
    const refresh = refreshHandler(["y-1"]);
    const me = meEndpoint();
    server.use(refresh.handler, me.handler);
    const release = me.holdNext();
    renderAfterSignIn();

    await waitFor(() => expect(me.seen).toEqual(["y-1"]));
    expect(screen.getByTestId("status")).toHaveTextContent(/^bootstrapping$/);
    expect(screen.getByText("Restoring your session")).toBeInTheDocument();
    expect(protectedRender).not.toHaveBeenCalled();
    release();
    await waitFor(() =>
      expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:switched$/),
    );
    expect(protectedRender).not.toHaveBeenCalled();
  });

  it("restores an ordinary session (no sign-in in this tab) as before", async () => {
    const refresh = refreshHandler(["y-1"]);
    const me = meEndpoint();
    server.use(refresh.handler, me.handler);
    renderAfterSignIn();

    await waitFor(() =>
      expect(screen.getByTestId("status")).toHaveTextContent("authenticated:Grace Hopper"),
    );
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("survives the bootstrap React runs twice (StrictMode) and still refuses another account", async () => {
    expectSignIn(USER.id);
    const refresh = refreshHandler(["y-1", "y-2"]);
    const me = meEndpoint();
    server.use(refresh.handler, me.handler);
    renderAfterSignIn(new QueryClient(), true);

    await waitFor(() =>
      expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:switched$/),
    );
    expect(protectedRender).not.toHaveBeenCalled();
    expect(expectedSignIn()).toBeNull();
  });

  it("keeps the expectation when the provider unmounts before the check, for the next mount", async () => {
    expectSignIn(USER.id);
    const refresh = refreshHandler(["y-1", "y-2"]);
    const me = meEndpoint();
    server.use(refresh.handler, me.handler);
    const release = me.holdNext();
    const { view } = renderAfterSignIn();
    await waitFor(() => expect(me.seen).toEqual(["y-1"]));
    view.unmount();
    release();
    await settle();
    expect(expectedSignIn()).toBe(USER.id);

    // Mounted again (navigation back into the signed-in pages): still refused.
    renderAfterSignIn();
    await waitFor(() =>
      expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:switched$/),
    );
    expect(protectedRender).not.toHaveBeenCalled();
  });

  it("keeps the expectation through a failed check, so a retry still refuses another account", async () => {
    expectSignIn(USER.id);
    const refresh = refreshHandler(["y-1", "y-2"]);
    let fail = true;
    const me = meEndpoint();
    server.use(
      refresh.handler,
      http.get("/api/v1/auth/me/", () => (fail ? HttpResponse.error() : undefined)),
      me.handler,
    );
    renderAfterSignIn();
    await waitFor(() => expect(screen.getByText("AEMS is unavailable")).toBeInTheDocument());
    expect(expectedSignIn()).toBe(USER.id);
    expect(protectedRender).not.toHaveBeenCalled();

    fail = false;
    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    await waitFor(() =>
      expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:switched$/),
    );
    expect(protectedRender).not.toHaveBeenCalled();
    expect(expectedSignIn()).toBeNull();
  });

  it("uses the expectation up when there is no session at all", async () => {
    expectSignIn(USER.id);
    const refresh = refreshHandler([""]);
    server.use(refresh.handler);
    renderAfterSignIn();
    await waitFor(() =>
      expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:missing$/),
    );
    expect(expectedSignIn()).toBeNull();
    expect(protectedRender).not.toHaveBeenCalled();
  });

  it("a later renewal of the accepted session is still verified against the same user", async () => {
    expectSignIn(USER.id);
    const refresh = refreshHandler(["x-1", "y-1"]);
    const me = meEndpoint();
    const data = dataEndpoint();
    server.use(refresh.handler, me.handler, data.handler);
    renderAfterSignIn();
    await waitFor(() =>
      expect(screen.getByTestId("status")).toHaveTextContent("authenticated:Ada Lovelace"),
    );
    await userEvent.click(screen.getByRole("button", { name: "Load" }));
    await waitFor(() =>
      expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated:switched$/),
    );
    expect(me.seen).toEqual(["x-1", "y-1"]);
  });
});
