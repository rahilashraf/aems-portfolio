import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { RootRedirect } from "@/components/session/root-redirect";
import { SessionGate } from "@/components/session/session-gate";
import { SessionProvider } from "@/lib/auth/session";
import { tokenStore } from "@/lib/auth/token-store";
import { LAST_ORGANIZATION_KEY } from "@/lib/org/last-organization";
import { problem, refreshHandler, setCsrfCookie, setupApiServer } from "@/test/api";
import { axeViolations } from "@/test/axe";
import {
  ORG_A,
  ORG_B,
  ORG_UNKNOWN,
  USER,
  membership,
  myOrganization,
  organization,
  page,
} from "@/test/fixtures";
import { renderWithProviders } from "@/test/render";

import { OrganizationChooser } from "./organization-chooser";
import { OrganizationLayout } from "./organization-layout";
import { OrganizationOverview } from "./organization-overview";

const router = { replace: vi.fn(), push: vi.fn() };
const navigation = { pathname: `/o/${ORG_A}` };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => navigation.pathname,
}));

const ADMIN = [
  "organization.view",
  "organization.update",
  "members.view",
  "members.manage",
  "invitations.manage",
  "roles.view",
  "roles.manage",
  "audit.view",
];

const server = setupApiServer();

function sessionHandlers() {
  return [
    refreshHandler(["access-1"]).handler,
    http.get("/api/v1/auth/me/", () => HttpResponse.json(USER)),
  ];
}

function inSession(children: ReactNode) {
  return renderWithProviders(
    <SessionProvider>
      <SessionGate>{children}</SessionGate>
    </SessionProvider>,
  );
}

function organizationRoute(id: string) {
  return inSession(
    <OrganizationLayout organizationId={id} defaultSidebarOpen>
      <OrganizationOverview />
    </OrganizationLayout>,
  );
}

beforeEach(() => {
  router.replace.mockReset();
  router.push.mockReset();
  tokenStore.clear();
  setCsrfCookie();
  navigation.pathname = `/o/${ORG_A}`;
});

describe("RootRedirect", () => {
  it("opens the last organization, otherwise the chooser", () => {
    const { unmount } = renderWithProviders(<RootRedirect />);
    expect(router.replace).toHaveBeenCalledWith("/organizations");
    expect(screen.getByRole("status")).toHaveTextContent("Opening AEMS");
    unmount();
    window.localStorage.setItem(LAST_ORGANIZATION_KEY, ORG_A);
    renderWithProviders(<RootRedirect />);
    expect(router.replace).toHaveBeenLastCalledWith(`/o/${ORG_A}`);
  });
});

describe("OrganizationChooser", () => {
  it("lists the caller's organizations with links and an accessible structure", async () => {
    let query = "";
    server.use(
      ...sessionHandlers(),
      http.get("/api/v1/organizations/", ({ request }) => {
        query = new URL(request.url).search;
        return HttpResponse.json(
          page([
            myOrganization(ORG_A, "Northwind Academy"),
            myOrganization(ORG_B, "Lakeside University"),
          ]),
        );
      }),
    );
    const { container } = inSession(<OrganizationChooser page={1} />);
    const list = await screen.findByRole("list", { name: "Your organizations" });
    const links = within(list).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([`/o/${ORG_A}`, `/o/${ORG_B}`]);
    expect(links[0]).toHaveTextContent(/Northwind Academy\s*School · Member since/);
    expect(query).toBe("?page=1&page_size=12");
    expect(screen.getByRole("heading", { level: 1, name: "Organizations" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Account menu" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Pagination" })).not.toBeInTheDocument();
    expect(document.title).toBe("Organizations · AEMS");
    expect(await axeViolations(container)).toEqual([]);
  });

  it("paginates with real links", async () => {
    server.use(
      ...sessionHandlers(),
      http.get("/api/v1/organizations/", () =>
        HttpResponse.json(
          page([myOrganization(ORG_B, "Campus 13")], {
            count: 14,
            page: 2,
            total_pages: 2,
            previous: "http://api/api/v1/organizations/?page=1",
          }),
        ),
      ),
    );
    inSession(<OrganizationChooser page={2} />);
    const pagination = await screen.findByRole("navigation", { name: "Pagination" });
    expect(pagination).toHaveTextContent("Page 2 of 2 · 14 organizations");
    expect(within(pagination).getByRole("link", { name: "Previous" })).toHaveAttribute(
      "href",
      "/organizations",
    );
    expect(within(pagination).getByRole("button", { name: "Next" })).toBeDisabled();
  });

  it("links to the next page with its number", async () => {
    server.use(
      ...sessionHandlers(),
      http.get("/api/v1/organizations/", () =>
        HttpResponse.json(
          page([myOrganization(ORG_A, "Campus 01")], {
            count: 14,
            total_pages: 2,
            next: "http://api/api/v1/organizations/?page=2",
          }),
        ),
      ),
    );
    inSession(<OrganizationChooser page={1} />);
    const pagination = await screen.findByRole("navigation", { name: "Pagination" });
    expect(within(pagination).getByRole("link", { name: "Next" })).toHaveAttribute(
      "href",
      "/organizations?page=2",
    );
    expect(within(pagination).getByRole("button", { name: "Previous" })).toBeDisabled();
  });

  it("explains an empty list without inventing actions", async () => {
    server.use(
      ...sessionHandlers(),
      http.get("/api/v1/organizations/", () => HttpResponse.json(page([]))),
    );
    inSession(<OrganizationChooser page={1} />);
    expect(await screen.findByText("No organizations yet")).toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("handles a page beyond the last one", async () => {
    server.use(
      ...sessionHandlers(),
      http.get("/api/v1/organizations/", () => problem(404, "page_not_found")),
    );
    inSession(<OrganizationChooser page={9} />);
    expect(await screen.findByText("This page doesn't exist")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to the first page" })).toHaveAttribute(
      "href",
      "/organizations",
    );
  });

  it("shows the request reference and retries after a failure", async () => {
    let calls = 0;
    server.use(
      ...sessionHandlers(),
      http.get("/api/v1/organizations/", () => {
        calls += 1;
        return calls <= 3
          ? problem(503, "service_unavailable", { requestId: "ref-503" })
          : HttpResponse.json(page([myOrganization(ORG_A, "Northwind Academy")]));
      }),
    );
    inSession(<OrganizationChooser page={1} />);
    const alert = await screen.findByRole("alert", {}, { timeout: 8000 });
    expect(alert).toHaveTextContent("Reference: ref-503");
    expect(calls).toBe(3); // the first attempt and two retries for a 5xx
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: /Northwind Academy/ })).toBeInTheDocument();
  }, 15_000);
});

describe("organization route", () => {
  function orgHandlers(permissions: string[], profile = true) {
    return [
      ...sessionHandlers(),
      http.get(`/api/v1/organizations/${ORG_A}/me/`, () =>
        HttpResponse.json(membership(ORG_A, "Northwind Academy", permissions)),
      ),
      http.get("/api/v1/organizations/", () =>
        HttpResponse.json(
          page([
            myOrganization(ORG_A, "Northwind Academy"),
            myOrganization(ORG_B, "Lakeside University"),
          ]),
        ),
      ),
      http.get(`/api/v1/organizations/${ORG_A}/`, () =>
        profile
          ? HttpResponse.json(organization(ORG_A, "Northwind Academy"))
          : problem(403, "permission_denied"),
      ),
    ];
  }

  it("renders the overview with the profile and the caller's access", async () => {
    server.use(...orgHandlers(ADMIN));
    const { container } = organizationRoute(ORG_A);
    expect(await screen.findByText("northwind-academy")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Overview" })).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "Organization profile" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Europe/London")).toBeInTheDocument();
    expect(
      within(screen.getByRole("list", { name: "Roles" })).getByText("Admin"),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("list", { name: "Permissions" })).getAllByRole("listitem"),
    ).toHaveLength(8);
    const nav = screen.getByRole("navigation", { name: "Main navigation" });
    expect(within(nav).getByRole("link", { name: "Overview" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("navigation", { name: "breadcrumb" })).toHaveTextContent(
      "Northwind Academy",
    );
    expect(window.localStorage.getItem(LAST_ORGANIZATION_KEY)).toBe(ORG_A);
    await waitFor(() => expect(document.title).toBe("Overview · Northwind Academy · AEMS"));
    expect(await axeViolations(container)).toEqual([]);
  });

  it("switches organization from the switcher", async () => {
    server.use(...orgHandlers(ADMIN));
    organizationRoute(ORG_A);
    await screen.findByText("northwind-academy");
    await userEvent.click(screen.getByRole("button", { name: /Switch organization/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Lakeside University/ }));
    expect(router.push).toHaveBeenCalledWith(`/o/${ORG_B}`);
    router.push.mockReset();
    await userEvent.click(screen.getByRole("button", { name: /Switch organization/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Northwind Academy/ }));
    expect(router.push).not.toHaveBeenCalled();
  });

  it("does not request the profile without organization.view", async () => {
    let profileRequests = 0;
    server.use(
      http.get(`/api/v1/organizations/${ORG_A}/`, () => {
        profileRequests += 1;
        return problem(403, "permission_denied");
      }),
      ...orgHandlers([]),
    );
    organizationRoute(ORG_A);
    expect(await screen.findByText("You can't view the organization profile")).toBeInTheDocument();
    expect(screen.getByText("No permissions")).toBeInTheDocument();
    expect(profileRequests).toBe(0);
  });

  it("shows permission denied when the API refuses the profile anyway", async () => {
    server.use(...orgHandlers(["organization.view"], false));
    organizationRoute(ORG_A);
    expect(await screen.findByText("You can't view the organization profile")).toBeInTheDocument();
  });

  it("shows an error with a retry when the profile fails", async () => {
    server.use(
      http.get(`/api/v1/organizations/${ORG_A}/`, () =>
        problem(400, "bad_request", { requestId: "p-1" }),
      ),
      ...orgHandlers(["organization.view"]),
    );
    organizationRoute(ORG_A);
    expect(
      await screen.findByText("The organization profile could not be loaded."),
    ).toBeInTheDocument();
    expect(screen.getByText("p-1")).toBeInTheDocument();
  });

  it("renders the same not-found view for malformed, unknown and forbidden organizations", async () => {
    window.localStorage.setItem(LAST_ORGANIZATION_KEY, ORG_UNKNOWN);
    let membershipRequests = 0;
    server.use(
      ...sessionHandlers(),
      http.get("/api/v1/organizations/:id/me/", ({ params }) => {
        membershipRequests += 1;
        return params.id === ORG_UNKNOWN
          ? problem(404, "not_found")
          : problem(403, "permission_denied");
      }),
    );
    const malformed = organizationRoute("not-a-uuid");
    const notFound = await screen.findByRole("heading", {
      level: 1,
      name: "Organization not found",
    });
    const malformedHtml = notFound.closest("main")?.outerHTML;
    expect(membershipRequests).toBe(0); // no request for an invalid id
    malformed.unmount();

    const unknown = organizationRoute(ORG_UNKNOWN);
    const unknownView = await screen.findByRole("heading", {
      level: 1,
      name: "Organization not found",
    });
    expect(unknownView.closest("main")?.outerHTML).toBe(malformedHtml);
    expect(window.localStorage.getItem(LAST_ORGANIZATION_KEY)).toBeNull(); // forgotten
    unknown.unmount();

    const { container } = organizationRoute(ORG_B);
    const forbiddenView = await screen.findByRole("heading", {
      level: 1,
      name: "Organization not found",
    });
    expect(forbiddenView.closest("main")?.outerHTML).toBe(malformedHtml);
    expect(screen.getByRole("link", { name: "View your organizations" })).toHaveAttribute(
      "href",
      "/organizations",
    );
    expect(await axeViolations(container)).toEqual([]);
  });

  it("offers a retry when the membership cannot be loaded", async () => {
    server.use(
      ...sessionHandlers(),
      http.get(`/api/v1/organizations/${ORG_A}/me/`, () =>
        problem(429, "throttled", { requestId: "t-1", headers: { "retry-after": "30" } }),
      ),
    );
    organizationRoute(ORG_A);
    expect(await screen.findByText("This organization could not be loaded.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("links to every organization when the switcher cannot list them all", async () => {
    server.use(
      http.get("/api/v1/organizations/", () =>
        HttpResponse.json(
          page([myOrganization(ORG_B, "Lakeside University")], { count: 120, total_pages: 2 }),
        ),
      ),
      ...orgHandlers(ADMIN),
    );
    organizationRoute(ORG_A);
    await screen.findByText("northwind-academy");
    await userEvent.click(screen.getByRole("button", { name: /Switch organization/ }));
    const menu = await screen.findByRole("menu");
    // The current organization is listed even when it is not on the first page.
    expect(within(menu).getByRole("menuitem", { name: /Northwind Academy/ })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "All organizations" })).toHaveAttribute(
      "href",
      "/organizations",
    );
  });
});
