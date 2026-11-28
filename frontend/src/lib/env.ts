import { z } from "zod";

/**
 * Server and build-time configuration (ADR-0020). Validated when `next.config.ts` loads, so an
 * invalid value fails `next dev`, `next build` and `next start` instead of running misconfigured,
 * and again by the API proxy before it forwards anything.
 *
 * There are no `NEXT_PUBLIC_*` variables: nothing here is exposed to the browser.
 */
const flag = z
  .enum(["true", "false"], { error: 'Expected "true" or "false".' })
  .optional()
  .transform((value) => value === "true");

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** An origin only (scheme, host, optional port): no path, query, fragment or credentials. */
const origin = z
  .url({
    protocol: /^https?$/,
    error: "Expected an http(s) origin such as https://api.example.org.",
  })
  .refine(
    (value) => {
      if (!/^https?:\/\//.test(value)) return false;
      const url = new URL(value);
      return url.href === `${url.origin}/` && !url.username && !url.password;
    },
    { error: "Expected an origin only: no path, query, fragment or credentials." },
  )
  .transform((value) => new URL(value).origin);

export const serverEnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    /** Enables the development-only review routes (/dev/ui, /dev/shell). Off by default. */
    AEMS_ENABLE_DEV_ROUTES: flag,
    /** Set by Vercel: "production" for the production deployment. */
    VERCEL_ENV: z.enum(["production", "preview", "development"]).optional(),
    /**
     * Django origin the same-origin proxy forwards `/api/v1/*` to (server-only). Required in
     * production builds and servers, where it must be https (a loopback host is allowed so that
     * production builds can run against a local backend, as in the E2E stack).
     */
    AEMS_API_ORIGIN: origin.optional(),
    /**
     * Number of trusted proxies in front of this server that append to X-Forwarded-For (0 = none,
     * the secure default: no client address is forwarded). See ADR-0020 part 2.
     */
    AEMS_TRUSTED_PROXY_HOPS: z
      .string()
      .regex(/^[0-5]$/, { error: "Expected an integer from 0 to 5." })
      .default("0")
      .transform(Number),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === "production") {
      if (!env.AEMS_API_ORIGIN) {
        ctx.addIssue({
          code: "custom",
          path: ["AEMS_API_ORIGIN"],
          message: "AEMS_API_ORIGIN is required in production.",
        });
      } else {
        const url = new URL(env.AEMS_API_ORIGIN);
        if (url.protocol !== "https:" && !LOOPBACK_HOSTS.has(url.hostname)) {
          ctx.addIssue({
            code: "custom",
            path: ["AEMS_API_ORIGIN"],
            message: "AEMS_API_ORIGIN must use https in production.",
          });
        }
      }
    }
    if (env.AEMS_ENABLE_DEV_ROUTES && env.VERCEL_ENV === "production") {
      ctx.addIssue({
        code: "custom",
        path: ["AEMS_ENABLE_DEV_ROUTES"],
        message: "Development review routes must not be enabled in a production deployment.",
      });
    }
  });

export type ServerEnv = z.infer<typeof serverEnvSchema>;

/** Parse and validate the environment; throws with every problem listed. */
export function parseServerEnv(
  source: Record<string, string | undefined> = process.env,
): ServerEnv {
  const result = serverEnvSchema.safeParse(source);
  if (!result.success) {
    throw new Error(`Invalid AEMS frontend configuration:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

/**
 * True only when the build enabled the development review routes. `next.config.ts` inlines the
 * validated AEMS_ENABLE_DEV_ROUTES value as AEMS_DEV_ROUTES_BUILD, so the decision is fixed at
 * build time and cannot be switched on by the runtime environment.
 */
export function devRoutesEnabled(
  buildFlag: string | undefined = process.env.AEMS_DEV_ROUTES_BUILD,
): boolean {
  return buildFlag === "true";
}
