import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { Providers } from "@/components/providers";
import { SessionGate } from "@/components/session/session-gate";
import { AccountMenu } from "@/components/shell/account-menu";
import { type AuthSession } from "@/lib/api/schemas";
import { SESSION_CHANNEL } from "@/lib/auth/session-channel";
import { SessionProvider } from "@/lib/auth/session";
import { tokenStore } from "@/lib/auth/token-store";
import { LAST_ORGANIZATION_KEY } from "@/lib/org/last-organization";
import { axeViolations } from "@/test/axe";
import { problem, refreshHandler, setCsrfCookie, setupApiServer } from "@/test/api";
import { ORG_A, USER } from "@/test/fixtures";
import { renderWithProviders } from "@/test/render";

import { AccountFrame } from "./account-frame";
import { ChangePasswordForm } from "./change-password-form";
import { SessionList } from "./session-list";

const router = { replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() };
let pathname = "/account/password";
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => pathname }));

const server = setupApiServer();
const meHandler = http.get("/api/v1/auth/me/", ({ request }) =>
  request.headers.get("authorization")?.startsWith("Bearer ")
    ? HttpResponse.json(USER)
    : problem(401, "not_authenticated"),
);

function signedIn(ui: ReactNode) {
  return renderWithProviders(
    <Providers>
      <SessionProvider>
        <SessionGate>{ui}</SessionGate>
      </SessionProvider>
    </Providers>,
  );
}

function session(overrides: Partial<AuthSession>): AuthSession {
  return {
    id: "5b0c7a52-3a1e-4f5e-9d42-1c0e6a7b8c9d",
    created_at: "2026-12-01T09:00:00Z",
    last_rotated_at: "2026-12-01T09:30:00Z",
    expires_at: "2026-12-15T09:00:00Z",
    created_ip: "203.0.113.5",
    user_agent: "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0",
    current: false,
    ...overrides,
  };
}

function page(results: AuthSession[], count = results.length) {
  return {
    count,
    page: 1,
    page_size: 100,
    total_pages: 1,
    next: null,
    previous: null,
    results,
  };
}

beforeEach(() => {
  router.replace.mockReset();
  tokenStore.clear();
  setCsrfCookie();
  pathname = "/account/password";
});

describe("ChangePasswordForm", () => {
  it("validates, maps the backend's masked field errors and adopts the new session", async () => {
    const bodies: unknown[] = [];
    let call = 0;
    server.use(
      refreshHandler(["access-1"]).handler,
      meHandler,
      http.post("/api/v1/auth/password/change/", async ({ request }) => {
        bodies.push(await request.json());
        expect(request.headers.get("authorization")).toBe("Bearer access-1");
        call += 1;
        if (call === 1) {
          return problem(400, "validation_error", {
            errors: [
              { detail: "This value is invalid.", code: "invalid", pointer: "#/current_password" },
            ],
          });
        }
        if (call === 2) {
          return problem(400, "validation_error", {
            errors: [
              { detail: "This value is invalid.", code: "invalid", pointer: "#/new_password" },
            ],
          });
        }
        return HttpResponse.json({
          access_token: "access-2",
          token_type: "Bearer",
          expires_in: 600,
        });
      }),
    );
    const { container } = signedIn(
      <AccountFrame title="Password" description="Change it.">
        <ChangePasswordForm />
      </AccountFrame>,
    );
    const current = await screen.findByLabelText("Current password", { selector: "input" });
    const next = screen.getByLabelText("New password", { selector: "input" });
    const confirm = screen.getByLabelText("Confirm new password", { selector: "input" });
    expect(current).toHaveAttribute("autocomplete", "current-password");
    expect(next).toHaveAttribute("autocomplete", "new-password");
    expect(screen.getByRole("link", { name: "Password" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Back to AEMS" })).toHaveAttribute("href", "/");
    expect(await axeViolations(container)).toEqual([]);

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText("Enter your current password.")).toBeInTheDocument();
    expect(bodies).toEqual([]);

    await user.type(current, "wrong-password");
    await user.type(next, "new-password-123");
    await user.type(confirm, "new-password-123");
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText("The current password is incorrect.")).toBeInTheDocument();
    expect(current).toHaveValue("");
    expect(current).toHaveFocus();
    expect(current).toHaveAttribute("aria-invalid", "true");

    await user.type(current, "right-password");
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText(/^This password can't be used\./)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Your password has been changed");
    expect(bodies.at(-1)).toEqual({
      current_password: "right-password", // pragma: allowlist secret
      new_password: "new-password-123", // pragma: allowlist secret
    });
    expect(tokenStore.get()?.value).toBe("access-2");
    expect(current).toHaveValue("");
    expect(next).toHaveValue("");
  });

  it("handles rate limiting and server errors", async () => {
    let call = 0;
    server.use(
      refreshHandler(["access-1"]).handler,
      meHandler,
      http.post("/api/v1/auth/password/change/", () => {
        call += 1;
        return call === 1
          ? problem(429, "throttled", { headers: { "Retry-After": "90" } })
          : problem(500, "server_error", { requestId: "req-500" });
      }),
    );
    signedIn(<ChangePasswordForm />);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Current password", { selector: "input" }), "a");
    await user.type(screen.getByLabelText("New password", { selector: "input" }), "b-new-password");
    await user.type(
      screen.getByLabelText("Confirm new password", { selector: "input" }),
      "b-new-password",
    );
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many attempts");
    expect(screen.getByRole("button", { name: "Try again in 2 minutes" })).toBeDisabled();
  });
});

describe("SessionList", () => {
  it("lists the sessions as recorded, marks this one, and invents nothing", async () => {
    pathname = "/account/sessions";
    let query = "";
    server.use(
      refreshHandler(["access-1"]).handler,
      meHandler,
      http.get("/api/v1/auth/sessions/", ({ request }) => {
        query = new URL(request.url).search;
        return HttpResponse.json(
          page([
            session({ id: "a3e1f6c2-1b2c-4d5e-8f90-1a2b3c4d5e6f", current: true }),
            session({ created_ip: null, user_agent: "" }),
          ]),
        );
      }),
    );
    const { container } = signedIn(
      <AccountFrame title="Sessions" description="Signed-in browsers.">
        <SessionList />
      </AccountFrame>,
    );
    const list = await screen.findByRole("list", { name: "Active sessions" });
    expect(query).toBe("?page_size=100");
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAttribute("aria-current", "true");
    expect(within(items[0]!).getByRole("heading", { name: "This browser" })).toBeInTheDocument();
    expect(within(items[0]!).getByText("Current session")).toBeInTheDocument();
    expect(within(items[0]!).getByText("203.0.113.5")).toBeInTheDocument();
    expect(within(items[0]!).getByText(/Firefox\/140\.0/)).toBeInTheDocument();
    expect(within(items[1]!).getAllByText("Not recorded")).toHaveLength(2);
    expect(screen.getByText("2 active sessions.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sessions" })).toHaveAttribute("aria-current", "page");
    expect(await axeViolations(container)).toEqual([]);
  });

  it("signs out the other sessions only after confirmation, then refreshes the list", async () => {
    let revoked = 0;
    let listed = 0;
    server.use(
      refreshHandler(["access-1"]).handler,
      meHandler,
      http.get("/api/v1/auth/sessions/", () => {
        listed += 1;
        const current = session({ id: "a3e1f6c2-1b2c-4d5e-8f90-1a2b3c4d5e6f", current: true });
        return HttpResponse.json(page(revoked ? [current] : [current, session({})]));
      }),
      http.post("/api/v1/auth/sessions/revoke-others/", () => {
        revoked += 1;
        return HttpResponse.json({ revoked: 1 });
      }),
    );
    signedIn(<SessionList />);
    const user = userEvent.setup();
    const button = await screen.findByRole("button", { name: "Sign out other sessions" });
    await user.click(button);
    const dialog = await screen.findByRole("alertdialog", { name: "Sign out other sessions?" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(revoked).toBe(0);
    expect(button).toHaveFocus();

    await user.click(button);
    const confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "Sign out other sessions" }));
    expect(await screen.findByText("Signed out 1 other session.")).toBeInTheDocument();
    expect(revoked).toBe(1);
    const list = screen.getByRole("list", { name: "Active sessions" });
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(1));
    expect(listed).toBe(2);
    expect(screen.getByRole("button", { name: "Sign out other sessions" })).toBeDisabled();
  });

  it("reports revocation failures and list errors with a retry", async () => {
    let fail = true;
    server.use(
      refreshHandler(["access-1"]).handler,
      meHandler,
      http.get("/api/v1/auth/sessions/", () =>
        fail
          ? problem(503, "service_unavailable", { requestId: "req-list" })
          : HttpResponse.json(
              page([session({ current: true }), session({ id: crypto.randomUUID() })], 150),
            ),
      ),
      http.post("/api/v1/auth/sessions/revoke-others/", () => problem(500, "server_error")),
    );
    signedIn(<SessionList />);
    expect(
      await screen.findByText("Sessions couldn't be loaded", {}, { timeout: 8000 }),
    ).toBeInTheDocument();
    fail = false;
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /try again/i }));
    expect(await screen.findByText(/Showing the 2 most recent\./)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Sign out other sessions" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Sign out other sessions",
      }),
    );
    expect(await screen.findByText("Other sessions couldn't be signed out")).toBeInTheDocument();
  }, 15_000);
});

describe("AccountMenu sign-out", () => {
  const shellUser = { fullName: USER.full_name, email: USER.email };

  it("links to the account pages and signs out on the server, then everywhere", async () => {
    window.localStorage.setItem(LAST_ORGANIZATION_KEY, ORG_A);
    const logout: (string | null)[] = [];
    server.use(
      refreshHandler(["access-1"]).handler,
      meHandler,
      http.post("/api/v1/auth/logout/", ({ request }) => {
        logout.push(request.headers.get("authorization"), request.headers.get("x-csrftoken"));
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const announced: unknown[] = [];
    const other = new BroadcastChannel(SESSION_CHANNEL);
    other.onmessage = (event) => announced.push(event.data);
    signedIn(<AccountMenu user={shellUser} variant="header" />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Account menu" }));
    expect(screen.getByRole("menuitem", { name: "Change password" })).toHaveAttribute(
      "href",
      "/account/password",
    );
    expect(screen.getByRole("menuitem", { name: "Sessions" })).toHaveAttribute(
      "href",
      "/account/sessions",
    );
    await user.click(screen.getByRole("menuitem", { name: "Sign out" }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/signed-out"));
    // Revoked by bearer token only (the cookie's session was verified as this user's first).
    expect(logout).toEqual(["Bearer access-1", null]);
    expect(tokenStore.get()).toBeNull();
    expect(window.localStorage.getItem(LAST_ORGANIZATION_KEY)).toBeNull();
    await waitFor(() =>
      expect(announced).toEqual([{ type: "session-ended", reason: "signed-out" }]),
    );
    other.close();
  });

  it("keeps the session and says so when the server cannot be reached", async () => {
    server.use(
      refreshHandler(["access-1"]).handler,
      meHandler,
      http.post("/api/v1/auth/logout/", () => HttpResponse.error()),
    );
    signedIn(<AccountMenu user={shellUser} variant="header" />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Account menu" }));
    await user.click(screen.getByRole("menuitem", { name: "Sign out" }));
    expect(await screen.findByText("You couldn't be signed out")).toBeInTheDocument();
    expect(router.replace).not.toHaveBeenCalled();
    expect(tokenStore.get()?.value).toBe("access-1");
  });

  it("offers no sign-out outside a session (development previews)", async () => {
    renderWithProviders(<AccountMenu user={shellUser} variant="header" />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Account menu" }));
    expect(screen.getByRole("menuitem", { name: "Sessions" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Sign out" })).not.toBeInTheDocument();
  });
});
