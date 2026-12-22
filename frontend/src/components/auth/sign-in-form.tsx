"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

import { CredentialForm } from "@/components/form/credential-form";
import { PasswordField } from "@/components/form/password-field";
import { TextField } from "@/components/form/text-field";
import { Button } from "@/components/ui/button";
import { login } from "@/lib/api/endpoints";
import { ApiError } from "@/lib/api/errors";
import { splitFieldErrors } from "@/lib/api/form-errors";
import { abandonSignIn, beginSignIn, expectSignIn } from "@/lib/auth/expected-sign-in";
import { revokeSession } from "@/lib/auth/logout";
import { sameOriginDestination } from "@/lib/auth/redirect";
import { withRefreshLock } from "@/lib/auth/refresh-coordinator";
import { formatWait, useRetryCountdown } from "@/lib/hooks/use-retry-countdown";

import { describeError, type DescribedError } from "./describe-error";
import { FormMessage } from "./form-message";

const schema = z.object({
  email: z
    .string()
    .trim()
    .min(1, "Enter your email address.")
    .max(254, "Enter a valid email address.")
    .pipe(z.email("Enter a valid email address.")),
  password: z.string().min(1, "Enter your password.").max(4096, "This password is too long."),
});
type Values = z.input<typeof schema>;

/** Unknown accounts, wrong passwords and inactive accounts are indistinguishable (backend 401). */
export const INVALID_CREDENTIALS_MESSAGE = "The email address or password is incorrect.";

/** Shown when the tab cannot keep the record that lets it check its session (L7). */
export const STORAGE_UNAVAILABLE_FAILURE: DescribedError = {
  title: "AEMS can't sign you in in this browser",
  detail:
    "This browser is blocking the site storage AEMS uses to confirm which account is signed in. Allow site data for AEMS, then try again.",
  reference: null,
};

/**
 * Sign-in (R1b). On success Django sets the HttpOnly refresh cookie; the response's access token
 * is deliberately not kept, and the signed-in pages restore the session from the cookie. Only the
 * signed-in user's id is kept (`expected-sign-in`: memory and this tab's sessionStorage), so that
 * restore can refuse another user's session. If it cannot be kept, the sign-in does not proceed.
 * `next` has already been validated by `safeNextPath`.
 */
export function SignInForm({ next }: { next: string }) {
  const router = useRouter();
  const [failure, setFailure] = useState<DescribedError | null>(null);
  const [succeeded, setSucceeded] = useState(false);
  const countdown = useRetryCountdown();
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { email: "", password: "" },
  });
  const { isSubmitting } = form.formState;

  const onSubmit = form.handleSubmit(async (values) => {
    setFailure(null);
    // Fail closed before any session exists if the expectation could not be kept (L7).
    const attempt = beginSignIn();
    if (attempt === null) {
      form.resetField("password");
      setFailure(STORAGE_UNAVAILABLE_FAILURE);
      return;
    }
    try {
      // Under the refresh lock: another tab's rotation of an older session cannot complete after
      // this sign-in and put that session's cookie back.
      const response = await withRefreshLock(() =>
        login({ email: values.email.trim(), password: values.password }),
      );
      // The signed-in pages restore the session from the shared cookie, which another tab may
      // replace first: they must find this user there, or refuse the session (L7).
      const recorded = expectSignIn(attempt, response.user.id);
      // A newer sign-in began meanwhile (this form was left and opened again): it decides.
      if (recorded === "superseded") return;
      if (recorded === "unavailable") {
        // The session just created could not be checked later: end it (by its own bearer token;
        // the shared cookie is not used) rather than leave it behind an error.
        await revokeSession(response.access_token).catch(() => undefined);
        form.resetField("password");
        setFailure(STORAGE_UNAVAILABLE_FAILURE);
        return;
      }
      setSucceeded(true);
      // Re-checked against the live origin at the point of use (defence in depth).
      router.replace(sameOriginDestination(next, window.location.origin));
    } catch (error) {
      abandonSignIn(attempt);
      // Never keep a password that did not work in the form.
      form.resetField("password");
      if (error instanceof ApiError && error.status === 401) {
        setFailure({ title: INVALID_CREDENTIALS_MESSAGE, detail: "", reference: null });
      } else if (error instanceof ApiError && error.status === 400 && error.fieldErrors.length) {
        const { byField, other } = splitFieldErrors(error.fieldErrors, ["email", "password"]);
        for (const [name, message] of Object.entries(byField)) {
          form.setError(name as keyof Values, { message: message as string });
        }
        if (other.length) setFailure({ title: other.join(" "), detail: "", reference: null });
      } else {
        if (error instanceof ApiError && error.status === 429) {
          countdown.start(error.retryAfter ?? 0);
        }
        setFailure(describeError(error));
      }
      form.setFocus(form.getValues("email") ? "password" : "email");
    }
  });

  const waiting = countdown.remaining > 0;
  const busy = isSubmitting || succeeded;

  return (
    <CredentialForm onSubmit={onSubmit} className="space-y-5" aria-busy={busy || undefined}>
      {failure ? (
        <FormMessage tone="error" title={failure.title} reference={failure.reference}>
          {failure.detail ? <p>{failure.detail}</p> : null}
        </FormMessage>
      ) : null}
      <TextField
        control={form.control}
        name="email"
        label="Email"
        type="email"
        inputMode="email"
        autoComplete="username"
        autoCapitalize="none"
        spellCheck={false}
      />
      <div className="space-y-2">
        <PasswordField
          control={form.control}
          name="password"
          label="Password"
          autoComplete="current-password"
        />
        <p className="text-sm">
          <Link
            href="/forgot-password"
            className="font-medium text-primary underline-offset-4 hover:underline"
          >
            Forgot your password?
          </Link>
        </p>
      </div>
      <Button type="submit" className="w-full" disabled={busy || waiting}>
        {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
        {busy
          ? "Signing in…"
          : waiting
            ? `Try again in ${formatWait(countdown.remaining)}`
            : "Sign in"}
      </Button>
    </CredentialForm>
  );
}
