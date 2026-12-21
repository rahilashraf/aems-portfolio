import { QueryClient, useQuery } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect } from "react";
import { z } from "zod";

import { SessionGate, signedOutDestination } from "@/components/session/session-gate";
import { apiRequest } from "@/lib/api/http";
import { problem, refreshHandler, setCsrfCookie, setupApiServer } from "@/test/api";
import { USER } from "@/test/fixtures";

import { SESSION_CHANNEL } from "./session-channel";
import { SessionProvider, useCurrentUser, useSession } from "./session";
import { tokenStore } from "./token-store";

const router = { replace: vi.fn(), push: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const server = setupApiServer();
const meHandler = http.get("/api/v1/auth/me/", ({ request }) =>
  request.headers.get("authorization")?.startsWith("Bearer ")
    ? HttpResponse.json(USER)
    : problem(401, "not_authenticated"),
);

function Signed() {
  const user = useCurrentUser();
  return <p>Signed in as {user.full_name}</p>;
}

function renderSession(children = <Signed />, queryClient?: QueryClient) {
  return render(
    <SessionProvider {...(queryClient ? { queryClient } : {})}>
      <SessionGate>{children}</SessionGate>
    </SessionProvider>,
  );
}

beforeEach(() => {
  router.replace.mockReset();
  tokenStore.clear();
  setCsrfCookie();
});

describe("SessionProvider and SessionGate", () => {
  it("shows the splash, then restores the session from the refresh cookie", async () => {
    const { handler, calls } = refreshHandler(["access-1"]);
    server.use(handler, meHandler);
    renderSession();
    expect(screen.getByRole("status")).toHaveTextContent("Restoring your session");
    expect(await screen.findByText("Signed in as Ada Lovelace")).toBeInTheDocument();
    expect(calls.count).toBe(1);
    expect(calls.csrf).toEqual(["csrf-cookie-value"]);
    expect(tokenStore.get()?.value).toBe("access-1");
    expect(window.localStorage.length + window.sessionStorage.length).toBe(0);
  });

  it("goes to /signed-out when there is no session", async () => {
    server.use(
      http.post("/api/v1/auth/token/refresh/", () => problem(401, "authentication_failed")),
    );
    renderSession();
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/signed-out"));
    expect(screen.queryByText(/Signed in as/)).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Signing out");
  });

  it("offers a retry instead of signing out when the API is unreachable", async () => {
    let attempts = 0;
    server.use(
      http.post("/api/v1/auth/token/refresh/", () => {
        attempts += 1;
        return attempts === 1
          ? HttpResponse.error()
          : HttpResponse.json({ access_token: "a", expires_in: 600 });
      }),
      meHandler,
    );
    renderSession();
    expect(await screen.findByRole("alert")).toHaveTextContent("AEMS is unavailable");
    expect(router.replace).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Signed in as Ada Lovelace")).toBeInTheDocument();
  });

  it("shows the request reference when the server fails", async () => {
    server.use(
      http.post("/api/v1/auth/token/refresh/", () =>
        problem(500, "server_error", { requestId: "ref-9" }),
      ),
    );
    renderSession();
    expect(await screen.findByRole("alert")).toHaveTextContent("Reference: ref-9");
  });

  it("refreshes reactively once on 401 and keeps the session", async () => {
    const { handler, calls } = refreshHandler(["access-1", "access-2"]);
    const seen: (string | null)[] = [];
    server.use(
      handler,
      meHandler,
      http.get("/api/v1/data/", ({ request }) => {
        seen.push(request.headers.get("authorization"));
        return seen.length === 1 ? problem(401, "token_expired") : HttpResponse.json({ ok: true });
      }),
    );
    function Data() {
      const query = useQuery({
        queryKey: ["data"],
        queryFn: () => apiRequest("/data/", { schema: z.object({ ok: z.boolean() }) }),
      });
      return <p>{query.data?.ok ? "data loaded" : "loading data"}</p>;
    }
    renderSession(<Data />);
    expect(await screen.findByText("data loaded")).toBeInTheDocument();
    expect(seen).toEqual(["Bearer access-1", "Bearer access-2"]);
    expect(calls.count).toBe(2);
  });

  it("ends the session everywhere when the API rejects a fresh token", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { handler } = refreshHandler(["access-1", "access-2"]);
    const otherTab = new BroadcastChannel(SESSION_CHANNEL);
    const broadcast: unknown[] = [];
    otherTab.onmessage = (event) => broadcast.push(event.data);
    server.use(
      handler,
      meHandler,
      http.get("/api/v1/data/", () => problem(401, "authentication_failed")),
    );
    function Data() {
      useQuery({
        queryKey: ["data"],
        queryFn: () => apiRequest("/data/", { schema: z.object({ ok: z.boolean() }) }),
      });
      return <p>page</p>;
    }
    renderSession(<Data />, queryClient);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/signed-out"));
    expect(tokenStore.get()).toBeNull();
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
    await waitFor(() => expect(broadcast).toEqual([{ type: "session-ended", reason: "expired" }]));
    otherTab.close();
  });

  it("drops the session when another tab announces its end", async () => {
    const queryClient = new QueryClient();
    const { handler } = refreshHandler(["access-1"]);
    server.use(handler, meHandler);
    renderSession(<Signed />, queryClient);
    await screen.findByText("Signed in as Ada Lovelace");
    expect(queryClient.getQueryData(["me"])).toEqual(USER);
    const otherTab = new BroadcastChannel(SESSION_CHANNEL);
    otherTab.postMessage({ type: "session-ended" });
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/signed-out"));
    expect(tokenStore.get()).toBeNull();
    expect(queryClient.getQueryData(["me"])).toBeUndefined();
    otherTab.close();
  });

  it("renews proactively before the access token expires", async () => {
    // A 2 s token renews at half-life (about one second); real tokens renew 60 s before expiry.
    const { handler, calls } = refreshHandler(["access-1", "access-2"], 2);
    server.use(handler, meHandler);
    renderSession();
    await screen.findByText("Signed in as Ada Lovelace");
    expect(calls.count).toBe(1);
    await waitFor(() => expect(calls.count).toBe(2), { timeout: 3000 });
    expect(tokenStore.get()?.value).toBe("access-2");
  });

  it("renews when a hidden tab becomes visible after the renewal time", async () => {
    const { handler, calls } = refreshHandler(["access-1", "access-2"], 600);
    let visibility: DocumentVisibilityState = "hidden";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    server.use(handler, meHandler);
    renderSession();
    await screen.findByText("Signed in as Ada Lovelace");
    visibility = "visible";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.count).toBe(1); // still well before the renewal time
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 545_000);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(calls.count).toBe(2));
  });

  it("forgets the access token when the page is hidden for navigation", async () => {
    const { handler } = refreshHandler(["access-1"]);
    server.use(handler, meHandler);
    renderSession();
    await screen.findByText("Signed in as Ada Lovelace");
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(tokenStore.get()).toBeNull();
  });
});

describe("R1b: sign-out reasons, destinations and token adoption", () => {
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("carries the page to return to when there is no session on a deep page", async () => {
    window.history.replaceState(null, "", "/o/abc/members?page=2");
    const otherTab = new BroadcastChannel(SESSION_CHANNEL);
    const broadcast: unknown[] = [];
    otherTab.onmessage = (event) => broadcast.push(event.data);
    server.use(
      http.post("/api/v1/auth/token/refresh/", () => problem(401, "authentication_failed")),
    );
    renderSession();
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith(
        "/signed-out?next=%2Fo%2Fabc%2Fmembers%3Fpage%3D2",
      ),
    );
    await waitFor(() => expect(broadcast).toEqual([{ type: "session-ended", reason: "expired" }]));
    otherTab.close();
  });

  it("does not offer to return after a deliberate sign-out in another tab", async () => {
    window.history.replaceState(null, "", "/o/abc");
    server.use(refreshHandler(["access-1"]).handler, meHandler);
    renderSession();
    await screen.findByText("Signed in as Ada Lovelace");
    const otherTab = new BroadcastChannel(SESSION_CHANNEL);
    otherTab.postMessage({ type: "session-ended", reason: "signed-out" });
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/signed-out"));
    otherTab.close();
  });

  it("signedOutDestination never carries the sign-in or API pages", () => {
    expect(signedOutDestination("signed-out", "/o/abc")).toBe("/signed-out");
    expect(signedOutDestination("expired", "/o/abc")).toBe("/signed-out?next=%2Fo%2Fabc");
    expect(signedOutDestination("missing", "/")).toBe("/signed-out");
    expect(signedOutDestination("missing", "//evil.example")).toBe("/signed-out");
    // The page belonged to the previous user of this browser's session: no return to it.
    expect(signedOutDestination("switched", "/o/abc")).toBe("/signed-out?reason=switched");
  });

  it("adopts a token for the live session only", async () => {
    server.use(refreshHandler(["access-1"]).handler, meHandler);
    const captured: { current: ReturnType<typeof useSession> | null } = { current: null };
    function Capture() {
      const session = useSession();
      useEffect(() => {
        captured.current = session;
      });
      return null;
    }
    render(
      <SessionProvider>
        <Capture />
      </SessionProvider>,
    );
    await waitFor(() => expect(captured.current?.state.status).toBe("authenticated"));
    act(() => captured.current!.adoptToken({ access_token: "access-new", expires_in: 600 }));
    expect(tokenStore.get()?.value).toBe("access-new");
    const otherTab = new BroadcastChannel(SESSION_CHANNEL);
    otherTab.postMessage({ type: "session-ended" });
    await waitFor(() => expect(captured.current?.state.status).toBe("unauthenticated"));
    act(() => captured.current!.adoptToken({ access_token: "access-late", expires_in: 600 }));
    expect(tokenStore.get()).toBeNull();
    otherTab.close();
  });
});

describe("hooks outside the provider", () => {
  it("throw a clear error", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    function Bare() {
      useSession();
      return null;
    }
    expect(() => render(<Bare />)).toThrow("useSession must be used within a SessionProvider.");
    spy.mockRestore();
  });

  it("useCurrentUser needs an authenticated session", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    server.use(http.post("/api/v1/auth/token/refresh/", () => new Promise(() => undefined)));
    function Eager() {
      useCurrentUser();
      return null;
    }
    expect(() =>
      render(
        <SessionProvider>
          <Eager />
        </SessionProvider>,
      ),
    ).toThrow("useCurrentUser needs an authenticated session.");
    spy.mockRestore();
  });
});
