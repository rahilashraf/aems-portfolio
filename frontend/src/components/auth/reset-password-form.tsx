"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

import { CredentialForm } from "@/components/form/credential-form";
import { PasswordField } from "@/components/form/password-field";
import { Button } from "@/components/ui/button";
import { confirmPasswordReset } from "@/lib/api/endpoints";
import { ApiError } from "@/lib/api/errors";
import { PASSWORD_FIELD_MESSAGES, splitFieldErrors } from "@/lib/api/form-errors";
import { consumeResetFragment, isResetFragment, type ResetLink } from "@/lib/auth/reset-link";
import { announceSessionEnded } from "@/lib/auth/session-channel";
import { formatWait, useRetryCountdown } from "@/lib/hooks/use-retry-countdown";

import { describeError, type DescribedError } from "./describe-error";
import { FormMessage } from "./form-message";

const schema = z
  .object({
    new_password: z.string().min(1, "Enter a new password."),
    confirm_password: z.string().min(1, "Enter the new password again."),
  })
  .refine((values) => values.new_password === values.confirm_password, {
    message: "The passwords don't match.",
    path: ["confirm_password"],
  });
type Values = z.input<typeof schema>;

export const PASSWORD_HINT =
  "Use a long password you don't use anywhere else. Common passwords, passwords made only of " +
  "numbers and passwords similar to your name or email address are not accepted.";

type Phase =
  { name: "reading" } | { name: "invalid" } | { name: "form"; link: ResetLink } | { name: "done" };

/**
 * Password reset confirmation (R1b). The link's `uid` and `token` come from the URL fragment
 * (never the query), are removed from the address bar as soon as they are read, and are kept
 * only in memory for this page. The password rules are the backend's: its messages are shown
 * on the field.
 */
export function ResetPasswordForm() {
  const [phase, setPhase] = useState<Phase>({ name: "reading" });
  const [failure, setFailure] = useState<DescribedError | null>(null);
  const countdown = useRetryCountdown();
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { new_password: "", confirm_password: "" },
  });
  const { isSubmitting } = form.formState;

  useEffect(() => {
    // The fragment exists only in the browser: read it after hydration, then remove it. A link
    // opened in a tab already on this page arrives as a fragment change.
    const read = () => {
      const arrived = window.location.hash !== "";
      const link = consumeResetFragment();
      setPhase((current) => {
        if (link) return { name: "form", link };
        // Nothing new in the URL (this effect run again, as React's StrictMode does, after the
        // fragment was removed): a link already accepted stays. A broken link is refused.
        if (!arrived && current.name === "form") return current;
        return { name: "invalid" };
      });
    };
    read();
    const onHashChange = () => {
      // Only a reset link replaces the current one. Any other fragment is in-page navigation,
      // such as "Skip to main content" (#main), and must not discard a valid link.
      if (isResetFragment(window.location.hash)) read();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const onSubmit = form.handleSubmit(async (values) => {
    if (phase.name !== "form") return;
    const credentials = phase.link;
    setFailure(null);
    try {
      await confirmPasswordReset({ ...credentials, new_password: values.new_password });
      // Single use: forget the link, and end this browser's other tabs (every session was revoked).
      form.reset();
      announceSessionEnded("expired");
      setPhase({ name: "done" });
    } catch (error) {
      if (error instanceof ApiError && error.code === "invalid_reset_token") {
        setPhase({ name: "invalid" });
        return;
      }
      if (error instanceof ApiError && error.status === 400 && error.fieldErrors.length) {
        const { byField, other } = splitFieldErrors(error.fieldErrors, ["new_password"]);
        if (byField.new_password) {
          form.setError("new_password", { message: PASSWORD_FIELD_MESSAGES.new_password });
        }
        if (other.length) {
          // uid/token rejected by format: the link itself is unusable.
          setPhase({ name: "invalid" });
          return;
        }
        form.setFocus("new_password");
        return;
      }
      if (error instanceof ApiError && error.status === 429) {
        countdown.start(error.retryAfter ?? 0);
      }
      setFailure(describeError(error));
    }
  });

  if (phase.name === "reading") {
    return <p className="text-sm text-muted-foreground">Checking your reset link…</p>;
  }

  if (phase.name === "invalid") {
    return (
      <div className="space-y-5">
        <FormMessage tone="error" title="This reset link can't be used">
          <p>
            It may be incomplete, expired or already used. Request a new link and use the most
            recent email.
          </p>
        </FormMessage>
        <Button asChild className="w-full">
          <Link href="/forgot-password">Request a new link</Link>
        </Button>
      </div>
    );
  }

  if (phase.name === "done") {
    return (
      <div className="space-y-5">
        <FormMessage tone="success" title="Your password has been reset">
          <p>
            For your security you&apos;ve been signed out everywhere. Sign in with your new
            password.
          </p>
        </FormMessage>
        <Button asChild className="w-full">
          <Link href="/sign-in">Sign in</Link>
        </Button>
      </div>
    );
  }

  const waiting = countdown.remaining > 0;
  return (
    <CredentialForm onSubmit={onSubmit} className="space-y-5" aria-busy={isSubmitting || undefined}>
      {failure ? (
        <FormMessage tone="error" title={failure.title} reference={failure.reference}>
          {failure.detail ? <p>{failure.detail}</p> : null}
        </FormMessage>
      ) : null}
      <PasswordField
        control={form.control}
        name="new_password"
        label="New password"
        description={PASSWORD_HINT}
        autoComplete="new-password"
      />
      <PasswordField
        control={form.control}
        name="confirm_password"
        label="Confirm new password"
        autoComplete="new-password"
      />
      <Button type="submit" className="w-full" disabled={isSubmitting || waiting}>
        {isSubmitting ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
        {isSubmitting
          ? "Resetting…"
          : waiting
            ? `Try again in ${formatWait(countdown.remaining)}`
            : "Reset password"}
      </Button>
    </CredentialForm>
  );
}
