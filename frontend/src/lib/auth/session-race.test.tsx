/**
 * FE1B-001 regression tests: a session that ends while authentication work is in flight must stay
 * ended. Each test holds a backend response open on a gate, ends the session (a cross-tab
 * "session-ended" notice, or the API rejecting a fresh token), then releases the response and
 * checks that nothing from the old session comes back: no access token, no authenticated state,
 * no cached user or data, no renewal and no further refresh.
 */
import { QueryClient, useQuery } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { SessionGate } from "@/components/session/session-gate";
import { apiRequest } from "@/lib/api/http";
import { problem, setCsrfCookie, setupApiServer } from "@/test/api";
import { USER } from "@/test/fixtures";

import { SessionProvider, useSession } from "./session";
import { SESSION_CHANNEL } from "./session-channel";
import { tokenStore } from "./token-store";

const router = { replace: vi.fn(), push: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const server = setupApiServer();

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** Counts refreshes; each one can be held open until released. */
function refreshEndpoint(tokens: string[], expiresIn = 600) {
  const calls: { count: number; gates: ReturnType<typeof gate>[]; hold: boolean } = {
    count: 0,
    gates: [],
    hold: false,
  };
  const handler = http.post("/api/v1/auth/token/refresh/", async () => {
    const index = calls.count;
    calls.count += 1;
    if (calls.hold) {
      const held = gate();
      calls.gates.push(held);
      await held.opened;
    }
    const token = tokens[Math.min(index, tokens.length - 1)];
    return token
      ? HttpResponse.json({ access_token: token, expires_in: expiresIn })
      : problem(401, "authentication_failed");
  });
  return { handler, calls };
}

let meRequests = 0;
const meHandler = http.get("/api/v1/auth/me/", () => {
  meRequests += 1;
  return HttpResponse.json(USER);
});

function announceEndFromAnotherTab() {
  const other = new BroadcastChannel(SESSION_CHANNEL);
  other.postMessage({ type: "session-ended" });
  // Closing immediately can drop the message before delivery; the other tab stays open.
  setTimeout(() => other.close(), 200);
}

async function waitForStatus(status: string) {
  await waitFor(() =>
    expect(screen.getByTestId("status")).toHaveTextContent(new RegExp(`^${status}$`)),
  );
}

async function waitForSessionEnd() {
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/signed-out"));
}

/** Let every pending promise, timer and MSW response settle. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

function Status() {
  const { state } = useSession();
  return <p data-testid="status">{state.status}</p>;
}

function renderSession(children = <p>application</p>, queryClient = new QueryClient()) {
  const view = render(
    <SessionProvider queryClient={queryClient}>
      <Status />
      <SessionGate>{children}</SessionGate>
    </SessionProvider>,
  );
  return { ...view, queryClient };
}

beforeEach(() => {
  router.replace.mockReset();
  tokenStore.clear();
  setCsrfCookie();
  meRequests = 0;
});

describe("session termination while authentication work is in flight (FE1B-001)", () => {
  it("during the bootstrap refresh: the late token is discarded", async () => {
    const refresh = refreshEndpoint(["late-token"]);
    refresh.calls.hold = true;
    server.use(refresh.handler, meHandler);
    renderSession();
    await waitFor(() => expect(refresh.calls.gates).toHaveLength(1));

    announceEndFromAnotherTab();
    await waitForSessionEnd();
    refresh.calls.gates[0]!.open();
    await settle();

    expect(tokenStore.get()).toBeNull();
    expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated$/);
    expect(meRequests).toBe(0);
  });

  it("during the bootstrap /auth/me/: no authenticated state and no cached user", async () => {
    const refresh = refreshEndpoint(["access-1"]);
    const meGate = gate();
    let meStarted = false;
    server.use(
      refresh.handler,
      http.get("/api/v1/auth/me/", async () => {
        meStarted = true;
        await meGate.opened;
        return HttpResponse.json(USER);
      }),
    );
    const { queryClient } = renderSession();
    await waitFor(() => expect(meStarted).toBe(true));

    announceEndFromAnotherTab();
    await waitForSessionEnd();
    meGate.open();
    await settle();

    expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated$/);
    expect(queryClient.getQueryData(["me"])).toBeUndefined();
    expect(tokenStore.get()).toBeNull();
  });

  it("during a renewal refresh: no token comes back and no renewal is scheduled", async () => {
    // A 2 s token renews after about one second.
    const refresh = refreshEndpoint(["access-1", "late-token", "after-end"], 2);
    server.use(refresh.handler, meHandler);
    renderSession();
    await waitForStatus("authenticated");
    refresh.calls.hold = true;
    await waitFor(() => expect(refresh.calls.gates).toHaveLength(1), { timeout: 3000 });

    announceEndFromAnotherTab();
    await waitForSessionEnd();
    refresh.calls.gates[0]!.open();
    await settle();

    expect(tokenStore.get()).toBeNull();
    expect(screen.getByTestId("status")).toHaveTextContent(/^unauthenticated$/);
    // No renewal was scheduled from the discarded result.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    });
    expect(refresh.calls.count).toBe(2);
  });

  it("during an authenticated request: the response is not cached or shown", async () => {
    const refresh = refreshEndpoint(["access-1"]);
    const dataGate = gate();
    let dataStarted = false;
    server.use(
      refresh.handler,
      meHandler,
      http.get("/api/v1/protected/", async () => {
        dataStarted = true;
        await dataGate.opened;
        return HttpResponse.json({ record: "protected-value" });
      }),
    );
    function Protected() {
      const query = useQuery({
        queryKey: ["protected"],
        queryFn: ({ signal }) =>
          apiRequest("/protected/", { schema: z.object({ record: z.string() }), signal }),
      });
      return <p>{query.data?.record ?? "no data"}</p>;
    }
    const { queryClient } = renderSession(<Protected />);
    await waitFor(() => expect(dataStarted).toBe(true));

    announceEndFromAnotherTab();
    await waitForSessionEnd();
    dataGate.open();
    await settle();

    expect(queryClient.getQueryData(["protected"])).toBeUndefined();
    expect(screen.queryByText("protected-value")).not.toBeInTheDocument();
    expect(tokenStore.get()).toBeNull();
  });

  it("during a reactive refresh after 401: no retry with a token from the ended session", async () => {
    const refresh = refreshEndpoint(["access-1", "late-token"]);
    const seen: (string | null)[] = [];
    server.use(
      refresh.handler,
      meHandler,
      http.get("/api/v1/protected/", ({ request }) => {
        seen.push(request.headers.get("authorization"));
        return seen.length === 1
          ? problem(401, "token_expired")
          : HttpResponse.json({ record: "protected-value" });
      }),
    );
    function Protected() {
      const query = useQuery({
        queryKey: ["protected"],
        queryFn: () => apiRequest("/protected/", { schema: z.object({ record: z.string() }) }),
        retry: false,
      });
      return <p>{query.data?.record ?? "no data"}</p>;
    }
    await act(async () => {
      renderSession(<Protected />);
    });
    await waitForStatus("authenticated");
    refresh.calls.hold = true;
    await waitFor(() => expect(refresh.calls.gates).toHaveLength(1));

    announceEndFromAnotherTab();
    await waitForSessionEnd();
    refresh.calls.gates[0]!.open();
    await settle();

    expect(seen).toEqual(["Bearer access-1"]); // never retried with "late-token"
    expect(tokenStore.get()).toBeNull();
    expect(screen.queryByText("protected-value")).not.toBeInTheDocument();
  });

  it("ended sessions do not refresh again: later requests fail without contacting the API", async () => {
    const refresh = refreshEndpoint(["access-1", "revived"]);
    server.use(refresh.handler, meHandler);
    renderSession();
    await waitForStatus("authenticated");
    announceEndFromAnotherTab();
    await waitForSessionEnd();
    await expect(
      apiRequest("/protected/", { schema: z.object({ record: z.string() }) }),
    ).rejects.toMatchObject({ status: 401 });
    expect(refresh.calls.count).toBe(1);
    expect(tokenStore.get()).toBeNull();
  });

  it("a new session starts cleanly and ignores results that belong to the previous one", async () => {
    const tokens = ["old-session-token", "new-session-token"];
    let index = 0;
    const oldGate = gate();
    server.use(
      http.post("/api/v1/auth/token/refresh/", async () => {
        const token = tokens[index]!;
        index += 1;
        if (token === "old-session-token") await oldGate.opened;
        return HttpResponse.json({ access_token: token, expires_in: 600 });
      }),
      meHandler,
    );
    function Remount() {
      const [generation, setGeneration] = useState(0);
      return (
        <>
          <button type="button" onClick={() => setGeneration((value) => value + 1)}>
            new session
          </button>
          <SessionProvider key={generation} queryClient={new QueryClient()}>
            <Status />
          </SessionProvider>
        </>
      );
    }
    render(<Remount />);
    await waitFor(() => expect(index).toBe(1)); // the first session's refresh is in flight

    // The user signs in again (FE-2): a new session provider bootstraps a new session.
    await act(async () => {
      screen.getByRole("button", { name: "new session" }).click();
    });
    await waitForStatus("authenticated");
    expect(tokenStore.get()?.value).toBe("new-session-token");

    oldGate.open(); // the previous session's refresh finally completes
    await settle();
    expect(tokenStore.get()?.value).toBe("new-session-token");
    expect(screen.getByTestId("status")).toHaveTextContent(/^authenticated$/);
  });

  it("still offers a retry after a temporary network failure, then recovers", async () => {
    let attempts = 0;
    server.use(
      http.post("/api/v1/auth/token/refresh/", () => {
        attempts += 1;
        return attempts === 1
          ? HttpResponse.error()
          : HttpResponse.json({ access_token: "access-2", expires_in: 600 });
      }),
      meHandler,
    );
    renderSession();
    await waitForStatus("error");
    await act(async () => {
      screen.getByRole("button", { name: "Try again" }).click();
    });
    await waitForStatus("authenticated");
    expect(tokenStore.get()?.value).toBe("access-2");
    expect(router.replace).not.toHaveBeenCalled();
  });
});
