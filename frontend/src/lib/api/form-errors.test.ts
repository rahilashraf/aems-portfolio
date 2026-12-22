import { describe, expect, it } from "vitest";

import { splitFieldErrors } from "./form-errors";

describe("splitFieldErrors", () => {
  it("assigns pointer errors to the form's fields and keeps the rest", () => {
    const { byField, other } = splitFieldErrors(
      [
        { detail: "Too short.", code: "invalid", pointer: "#/new_password" },
        { detail: "Too common.", code: "invalid", pointer: "#/new_password" },
        { detail: "Enter an email.", code: "required", pointer: "#/email" },
        { detail: "Bad link.", code: "invalid", pointer: "#/uid" },
        { detail: "Whole form.", code: "invalid", pointer: "#" },
        { detail: "No pointer.", code: "invalid" },
      ],
      ["new_password", "email"],
    );
    expect(byField).toEqual({ new_password: "Too short. Too common.", email: "Enter an email." }); // pragma: allowlist secret
    expect(other).toEqual(["Bad link.", "Whole form.", "No pointer."]);
  });
});
