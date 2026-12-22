import { render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { CredentialForm } from "./credential-form";

function Fields() {
  return (
    <>
      <label>
        Password
        <input name="password" type="password" />
      </label>
      <button type="submit">Sign in</button>
    </>
  );
}

describe("CredentialForm", () => {
  it("server-renders a POST form whose controls are disabled until hydration", () => {
    const html = renderToString(
      <CredentialForm className="space-y-5">
        <Fields />
      </CredentialForm>,
    );
    const form = /<form[^>]*>/.exec(html)?.[0] ?? "";
    expect(form).toContain('method="post"');
    expect(form).toMatch(/novalidate/i);
    expect(html).toMatch(/<fieldset[^>]*disabled/);
    expect(html).toContain("space-y-5");
  });

  it("enables its controls in the browser and submits through the handler", () => {
    const onSubmit = vi.fn((event: { preventDefault(): void }) => event.preventDefault());
    render(
      <CredentialForm aria-label="Sign in" onSubmit={onSubmit}>
        <Fields />
      </CredentialForm>,
    );
    expect(screen.getByRole("group")).toBeEnabled();
    expect(screen.getByLabelText("Password")).toBeEnabled();
    screen.getByRole("button", { name: "Sign in" }).click();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
