import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  beginSignIn,
  clearExpectedSignIn,
  expectSignIn,
  readExpectedSignIn,
} from "@/lib/auth/expected-sign-in";
import { SESSION_CHANNEL } from "@/lib/auth/session-channel";
import { axeViolations } from "@/test/axe";
import { problem, setupApiServer } from "@/test/api";
import { USER } from "@/test/fixtures";
import { renderWithProviders } from "@/test/render";

import { ForgotPasswordForm } from "./forgot-password-form";
import { ResetPasswordForm } from "./reset-password-form";
import { INVALID_CREDENTIALS_MESSAGE, SignInForm } from "./sign-in-form";

const router = { replace: vi.fn(), push: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const server = setupApiServer();
const PASSWORD = "correct horse battery staple"; // pragma: allowlist secret
const GENERIC_RESET =
  "If an account exists for that email address, a password reset link will be sent to it.";

beforeEach(() => {
  router.replace.mockReset();
  clearExpectedSignIn();
});

const EXPECTED_SIGN_IN_KEY = "aems.expectedSignIn";

/** The user id this tab's next bootstrap will expect, or null. */
function expectedUser(): string | null {
  const read = readExpectedSignIn();
  return read.status === "expected" ? read.expectation.userId : null;
}

/** Make every access to this tab's sessionStorage throw, as blocked site data does. */
function blockSessionStorage(): () => void {
  const original = Object.getOwnPropertyDescriptor(window, "sessionStorage");
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    get() {
      throw new DOMException("The operation is insecure.", "SecurityError");
    },
  });
  return () => {
    if (original) Object.defineProperty(window, "sessionStorage", original);
    else delete (window as { sessionStorage?: Storage }).sessionStorage;
  };
}
afterEach(() => window.history.replaceState(null, "", "/"));

async function fillSignIn(email = USER.email, password = PASSWORD) {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Email"), email);
  await user.type(screen.getByLabelText("Password", { selector: "input" }), password);
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  return user;
}

describe("SignInForm", () => {
  it("validates on the client, with errors linked to the fields", async () => {
    let requests = 0;
    server.use(
      http.post("/api/v1/auth/login/", () => {
        requests += 1;
        return HttpResponse.json({});
      }),
    );
    const { container } = renderWithProviders(<SignInForm next="/" />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    const email = screen.getByLabelText("Email");
    expect(await screen.findByText("Enter your email address.")).toBeInTheDocument();
    expect(screen.getByText("Enter your password.")).toBeInTheDocument();
    expect(email).toHaveAttribute("aria-invalid", "true");
    expect(email.getAttribute("aria-describedby")).toContain(
      screen.getByText("Enter your email address.").id,
    );
    expect(email).toHaveFocus();
    await user.type(email, "not-an-email");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Enter a valid email address.")).toBeInTheDocument();
    expect(requests).toBe(0);
    expect(await axeViolations(container)).toEqual([]);
  });

  it("shows and hides the password with an accessible toggle", async () => {
    renderWithProviders(<SignInForm next="/" />);
    const user = userEvent.setup();
    const input = screen.getByLabelText("Password", { selector: "input" });
    const toggle = screen.getByRole("button", { name: "Show password" });
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveAttribute("autocomplete", "current-password");
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle).toHaveAttribute("aria-controls", input.id);
    expect(toggle).toHaveAttribute("type", "button");
    await user.click(toggle);
    expect(input).toHaveAttribute("type", "text");
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    await user.click(toggle);
    expect(input).toHaveAttribute("type", "password");
  });

  it("signs in with a JSON body, keeps no token and goes to the validated destination", async () => {
    let body: unknown = null;
    let url = "";
    server.use(
      http.post("/api/v1/auth/login/", async ({ request }) => {
        body = await request.json();
        url = request.url;
        return HttpResponse.json({
          access_token: "login-token",
          token_type: "Bearer",
          expires_in: 600,
          user: USER,
        });
      }),
    );
    renderWithProviders(<SignInForm next="/o/abc" />);
    await fillSignIn(`  ${USER.email} `);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/o/abc"));
    expect(body).toEqual({ email: USER.email, password: PASSWORD });
    expect(url).not.toContain(PASSWORD);
    expect(screen.getByRole("button", { name: "Signing in…" })).toBeDisabled();
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain(
      "login-token",
    );
  });

  it("expects the session to belong to the user the server signed in, from its response (L7)", async () => {
    // The typed address is not the identity: the server's answer is, whatever was typed.
    const signedIn = { ...USER, id: "6a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c5d" };
    server.use(
      http.post("/api/v1/auth/login/", () =>
        HttpResponse.json({ access_token: "login-token", expires_in: 600, user: signedIn }),
      ),
    );
    renderWithProviders(<SignInForm next="/" />);
    await fillSignIn("SOMEONE@example.org");
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/"));
    expect(expectedUser()).toBe(signedIn.id);
    // Kept for a full page load in this tab's sessionStorage, as the user id alone: no token,
    // address or profile, nothing in localStorage, a cookie or the destination.
    const stored = JSON.parse(
      window.sessionStorage.getItem(EXPECTED_SIGN_IN_KEY) ?? "null",
    ) as Record<string, unknown>;
    expect(Object.keys(stored).sort()).toEqual(["attempt", "createdAt", "userId", "v"]);
    expect(stored.userId).toBe(signedIn.id);
    expect(window.sessionStorage).toHaveLength(1);
    expect(JSON.stringify(window.sessionStorage)).not.toContain("login-token");
    expect(JSON.stringify(window.sessionStorage)).not.toMatch(/someone|example\.org|Ada/i);
    expect(JSON.stringify(window.localStorage)).not.toContain(signedIn.id);
    expect(document.cookie).not.toContain(signedIn.id);
    expect(String(router.replace.mock.calls[0]?.[0])).not.toContain(signedIn.id);
  });

  it("leaves no expectation from an earlier sign-in after a failed attempt (L7)", async () => {
    expectSignIn(beginSignIn()!, USER.id); // an earlier sign-in in this tab
    server.use(
      http.post("/api/v1/auth/login/", () =>
        problem(401, "invalid_credentials", { detail: "Invalid email or password." }),
      ),
    );
    renderWithProviders(<SignInForm next="/" />);
    await fillSignIn();
    expect(await screen.findByRole("alert")).toHaveTextContent(INVALID_CREDENTIALS_MESSAGE);
    expect(expectedUser()).toBeNull();
    expect(window.sessionStorage.getItem(EXPECTED_SIGN_IN_KEY)).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("does not sign in at all when this tab's storage is unavailable (L7, fails closed)", async () => {
    let logins = 0;
    server.use(
      http.post("/api/v1/auth/login/", () => {
        logins += 1;
        return HttpResponse.json({ access_token: "login-token", expires_in: 600, user: USER });
      }),
    );
    const restore = blockSessionStorage();
    try {
      renderWithProviders(<SignInForm next="/" />);
      await fillSignIn();
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "AEMS can't sign you in in this browser",
      );
    } finally {
      restore();
    }
    expect(logins).toBe(0); // no session was created
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Password", { selector: "input" })).toHaveValue("");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
  });

  it("ends the new session by its own token if the expectation cannot be stored after the login (L7)", async () => {
    const revoked: { authorization: string | null; cookie: string | null }[] = [];
    server.use(
      http.post("/api/v1/auth/login/", () => {
        // Storage fills up (or is blocked) between the check before the login and the record.
        vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
          throw new DOMException("Quota exceeded.", "QuotaExceededError");
        });
        return HttpResponse.json({ access_token: "login-token", expires_in: 600, user: USER });
      }),
      http.post("/api/v1/auth/logout/", ({ request }) => {
        revoked.push({
          authorization: request.headers.get("Authorization"),
          cookie: request.headers.get("Cookie"),
        });
        return new HttpResponse(null, { status: 204 });
      }),
    );
    renderWithProviders(<SignInForm next="/" />);
    await fillSignIn();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "AEMS can't sign you in in this browser",
    );
    expect(revoked).toEqual([{ authorization: "Bearer login-token", cookie: null }]);
    expect(router.replace).not.toHaveBeenCalled();
    expect(expectedUser()).toBeNull();
  });

  it("lets a newer sign-in decide when an older one completes late (L7)", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post("/api/v1/auth/login/", async () => {
        await held;
        return HttpResponse.json({ access_token: "login-token", expires_in: 600, user: USER });
      }),
    );
    const view = renderWithProviders(<SignInForm next="/" />);
    await fillSignIn();
    // The form is left and a new sign-in begins (in another mount of the form) before it ends.
    view.unmount();
    const newer = beginSignIn()!;
    release();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // The older login records nothing and does not navigate; the newer attempt still can record.
    expect(router.replace).not.toHaveBeenCalled();
    expect(expectedUser()).toBeNull();
    expect(expectSignIn(newer, USER.id)).toBe("recorded");
  });

  it("answers wrong credentials with one generic message and clears the password", async () => {
    server.use(
      http.post("/api/v1/auth/login/", () =>
        problem(401, "invalid_credentials", { detail: "Invalid email or password." }),
      ),
    );
    renderWithProviders(<SignInForm next="/" />);
    await fillSignIn();
    expect(await screen.findByRole("alert")).toHaveTextContent(INVALID_CREDENTIALS_MESSAGE);
    expect(screen.getByLabelText("Password", { selector: "input" })).toHaveValue("");
    expect(screen.getByLabelText("Email")).toHaveValue(USER.email);
    expect(screen.getByLabelText("Password", { selector: "input" })).toHaveFocus();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("disables sign-in for the Retry-After period when rate limited", async () => {
    server.use(
      http.post("/api/v1/auth/login/", () =>
        problem(429, "throttled", { headers: { "Retry-After": "2" } }),
      ),
    );
    renderWithProviders(<SignInForm next="/" />);
    await fillSignIn();
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many attempts");
    const button = await screen.findByRole("button", { name: /Try again in \d seconds?/ });
    expect(button).toBeDisabled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled(), {
      timeout: 4000,
    });
  });

  it("maps field errors and reports unreachable servers", async () => {
    let call = 0;
    server.use(
      http.post("/api/v1/auth/login/", () => {
        call += 1;
        return call === 1
          ? problem(400, "validation_error", {
              errors: [{ detail: "Too long.", code: "max_length", pointer: "#/email" }],
            })
          : HttpResponse.error();
      }),
    );
    renderWithProviders(<SignInForm next="/" />);
    const user = await fillSignIn();
    expect(await screen.findByText("Too long.")).toBeInTheDocument();
    await user.type(screen.getByLabelText("Password", { selector: "input" }), PASSWORD);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("AEMS couldn't be reached");
  });
});

describe("ForgotPasswordForm", () => {
  it("shows the API's generic answer, the same for every address", async () => {
    const emails: string[] = [];
    server.use(
      http.post("/api/v1/auth/password/reset/", async ({ request }) => {
        emails.push(((await request.json()) as { email: string }).email);
        return HttpResponse.json({ detail: GENERIC_RESET }, { status: 202 });
      }),
    );
    const { container, unmount } = renderWithProviders(<ForgotPasswordForm />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Send reset link" }));
    expect(await screen.findByText("Enter your email address.")).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
    await user.type(screen.getByLabelText("Email"), "someone@example.org");
    await user.click(screen.getByRole("button", { name: "Send reset link" }));
    const first = (await screen.findByRole("alert")).textContent;
    expect(first).toContain(GENERIC_RESET);
    expect(screen.getByRole("link", { name: "Back to sign in" })).toHaveAttribute(
      "href",
      "/sign-in",
    );
    unmount();
    renderWithProviders(<ForgotPasswordForm />);
    await user.type(screen.getByLabelText("Email"), "nobody@example.org");
    await user.click(screen.getByRole("button", { name: "Send reset link" }));
    expect((await screen.findByRole("alert")).textContent).toBe(first);
    expect(emails).toEqual(["someone@example.org", "nobody@example.org"]);
  });

  it("handles rate limiting and field errors", async () => {
    let call = 0;
    server.use(
      http.post("/api/v1/auth/password/reset/", () => {
        call += 1;
        return call === 1
          ? problem(400, "validation_error", {
              errors: [
                { detail: "Enter a valid email address.", code: "invalid", pointer: "#/email" },
              ],
            })
          : problem(429, "throttled", { headers: { "Retry-After": "120" } });
      }),
    );
    renderWithProviders(<ForgotPasswordForm />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Email"), "a@example.org");
    await user.click(screen.getByRole("button", { name: "Send reset link" }));
    expect(await screen.findByText("Enter a valid email address.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Send reset link" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many attempts");
    expect(screen.getByRole("button", { name: "Try again in 2 minutes" })).toBeDisabled();
  });
});

describe("ResetPasswordForm", () => {
  function openLink(hash = "#uid=MQ&token=abc-123") {
    window.history.replaceState(null, "", `/reset-password${hash}`);
  }

  async function submit(password: string, confirm = password) {
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("New password", { selector: "input" }), password);
    await user.type(screen.getByLabelText("Confirm new password", { selector: "input" }), confirm);
    await user.click(screen.getByRole("button", { name: "Reset password" }));
    return user;
  }

  it("reads the link from the fragment once, removes it and resets the password", async () => {
    let body: unknown = null;
    server.use(
      http.post("/api/v1/auth/password/reset/confirm/", async ({ request }) => {
        body = await request.json();
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const announced: unknown[] = [];
    const other = new BroadcastChannel(SESSION_CHANNEL);
    other.onmessage = (event) => announced.push(event.data);
    openLink();
    const { container } = renderWithProviders(<ResetPasswordForm />);
    expect(await screen.findByLabelText("New password", { selector: "input" })).toBeInTheDocument();
    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain("abc-123");
    expect(await axeViolations(container)).toEqual([]);

    await submit("a-new-password-1", "something-else");
    expect(await screen.findByText("The passwords don't match.")).toBeInTheDocument();
    expect(body).toBeNull();

    const user = userEvent.setup();
    const confirm = screen.getByLabelText("Confirm new password", { selector: "input" });
    await user.clear(confirm);
    await user.type(confirm, "a-new-password-1");
    await user.click(screen.getByRole("button", { name: "Reset password" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Your password has been reset");
    expect(body).toEqual({ uid: "MQ", token: "abc-123", new_password: "a-new-password-1" }); // pragma: allowlist secret
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/sign-in");
    await waitFor(() => expect(announced).toEqual([{ type: "session-ended", reason: "expired" }]));
    other.close();
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain(
      "abc-123",
    );
  });

  it("explains a missing link and offers a new one", async () => {
    window.history.replaceState(null, "", "/reset-password");
    renderWithProviders(<ResetPasswordForm />);
    expect(await screen.findByRole("alert")).toHaveTextContent("This reset link can't be used");
    expect(screen.getByRole("link", { name: "Request a new link" })).toHaveAttribute(
      "href",
      "/forgot-password",
    );
  });

  it("picks up a link opened while the page is already showing", async () => {
    window.history.replaceState(null, "", "/reset-password");
    renderWithProviders(<ResetPasswordForm />);
    await screen.findByRole("alert");
    act(() => {
      window.history.replaceState(null, "", "/reset-password#uid=MQ&token=abc-123");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(await screen.findByLabelText("New password", { selector: "input" })).toBeInTheDocument();
    expect(window.location.hash).toBe("");
  });

  /** Records the reset confirmation's body. */
  function confirmEndpoint() {
    const bodies: unknown[] = [];
    server.use(
      http.post("/api/v1/auth/password/reset/confirm/", async ({ request }) => {
        bodies.push(await request.json());
        return new HttpResponse(null, { status: 204 });
      }),
    );
    return bodies;
  }

  function fragmentChange(url: string) {
    act(() => {
      window.history.pushState(null, "", url);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
  }

  it("keeps a valid link when the skip link (#main) or another in-page fragment is followed", async () => {
    const bodies = confirmEndpoint();
    openLink();
    renderWithProviders(<ResetPasswordForm />);
    await screen.findByLabelText("New password", { selector: "input" });

    fragmentChange("/reset-password#main");
    fragmentChange("/reset-password#somewhere-else");
    expect(screen.queryByText("This reset link can't be used")).not.toBeInTheDocument();
    // In-page fragments are left for the browser: only reset links are removed.
    expect(window.location.hash).toBe("#somewhere-else");

    await submit("a-new-password-1");
    expect(await screen.findByRole("alert")).toHaveTextContent("Your password has been reset");
    expect(bodies).toEqual([{ uid: "MQ", token: "abc-123", new_password: "a-new-password-1" }]); // pragma: allowlist secret
  });

  it("keeps a valid link when React runs the effect twice (StrictMode)", async () => {
    const bodies = confirmEndpoint();
    openLink();
    // StrictMode at the root, as in the application (next.config.ts `reactStrictMode`): only
    // then does React replay the effect on mount.
    render(
      <StrictMode>
        <ResetPasswordForm />
      </StrictMode>,
    );
    await screen.findByLabelText("New password", { selector: "input" });
    expect(screen.queryByText("This reset link can't be used")).not.toBeInTheDocument();
    expect(window.location.hash).toBe("");

    await submit("a-new-password-1");
    expect(await screen.findByRole("alert")).toHaveTextContent("Your password has been reset");
    expect(bodies).toEqual([{ uid: "MQ", token: "abc-123", new_password: "a-new-password-1" }]); // pragma: allowlist secret
  });

  it("switches to a newer reset link opened while the form is showing", async () => {
    const bodies = confirmEndpoint();
    openLink();
    renderWithProviders(<ResetPasswordForm />);
    await screen.findByLabelText("New password", { selector: "input" });

    fragmentChange("/reset-password#uid=Mg&token=def-456");
    expect(window.location.hash).toBe("");
    await submit("a-new-password-1");
    expect(await screen.findByRole("alert")).toHaveTextContent("Your password has been reset");
    expect(bodies).toEqual([{ uid: "Mg", token: "def-456", new_password: "a-new-password-1" }]); // pragma: allowlist secret
  });

  it("refuses, and removes, a broken reset link opened while the form is showing", async () => {
    openLink();
    renderWithProviders(<ResetPasswordForm />);
    await screen.findByLabelText("New password", { selector: "input" });

    fragmentChange("/reset-password#uid=MQ&token=<script>");
    expect(await screen.findByRole("alert")).toHaveTextContent("This reset link can't be used");
    expect(window.location.hash).toBe("");
  });

  it("does not bring a consumed link back when the page is mounted again", async () => {
    openLink();
    const first = renderWithProviders(<ResetPasswordForm />);
    await screen.findByLabelText("New password", { selector: "input" });
    first.unmount();

    renderWithProviders(<ResetPasswordForm />);
    expect(await screen.findByRole("alert")).toHaveTextContent("This reset link can't be used");
    expect(window.location.href).not.toContain("abc-123");
  });

  it.each([
    ["an invalid, expired or used token", problem(400, "invalid_reset_token")],
    [
      "a malformed uid",
      problem(400, "validation_error", {
        errors: [{ detail: "This value is invalid.", code: "invalid", pointer: "#/uid" }],
      }),
    ],
  ])("treats %s as an unusable link", async (_, response) => {
    server.use(http.post("/api/v1/auth/password/reset/confirm/", () => response));
    openLink();
    renderWithProviders(<ResetPasswordForm />);
    await screen.findByLabelText("New password", { selector: "input" });
    await submit("a-new-password-1");
    expect(await screen.findByRole("alert")).toHaveTextContent("This reset link can't be used");
  });

  it("shows the password rules when the backend rejects the password, and rate limits", async () => {
    let call = 0;
    server.use(
      http.post("/api/v1/auth/password/reset/confirm/", () => {
        call += 1;
        return call === 1
          ? problem(400, "validation_error", {
              errors: [
                { detail: "This value is invalid.", code: "invalid", pointer: "#/new_password" },
              ],
            })
          : problem(429, "throttled", { headers: { "Retry-After": "30" } });
      }),
    );
    openLink();
    renderWithProviders(<ResetPasswordForm />);
    await screen.findByLabelText("New password", { selector: "input" });
    const user = await submit("password1234");
    expect(await screen.findByText(/^This password can't be used\./)).toBeInTheDocument();
    expect(screen.getByLabelText("New password", { selector: "input" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Reset password" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many attempts");
    expect(screen.getByRole("button", { name: "Try again in 30 seconds" })).toBeDisabled();
  });
});
