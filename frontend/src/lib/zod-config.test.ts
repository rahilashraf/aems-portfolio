import { describe, expect, it } from "vitest";
import { z } from "zod";

import "./zod-config";

describe("zod configuration", () => {
  it("never compiles parsers with Function (the CSP forbids eval)", () => {
    expect(z.config().jitless).toBe(true);
  });
});
