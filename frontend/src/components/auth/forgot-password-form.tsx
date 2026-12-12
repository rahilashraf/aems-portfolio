"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

import { CredentialForm } from "@/components/form/credential-form";
import { TextField } from "@/components/form/text-field";
import { Button } from "@/components/ui/button";
import { requestPasswordReset } from "@/lib/api/endpoints";
import { ApiError } from "@/lib/api/errors";
import { splitFieldErrors } from "@/lib/api/form-errors";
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
});
type Values = z.input<typeof schema>;

/**
 * Password reset request (R1b). The API answers 202 with the same text whether or not an account
 * exists, and this page shows exactly that text, so it reveals nothing about accounts either.
 */
export function ForgotPasswordForm() {
  const [failure, setFailure] = useState<DescribedError | null>(null);
  const [accepted, setAccepted] = useState<string | null>(null);
  const countdown = useRetryCountdown();
  const form = useForm<Values>({ resolver: zodResolver(schema), defaultValues: { email: "" } });
  const { isSubmitting } = form.formState;

  const onSubmit = form.handleSubmit(async (values) => {
    setFailure(null);
    try {
      const response = await requestPasswordReset(values.email.trim());
      setAccepted(response.detail);
    } catch (error) {
      if (error instanceof ApiError && error.status === 400 && error.fieldErrors.length) {
        const { byField, other } = splitFieldErrors(error.fieldErrors, ["email"]);
        if (byField.email) form.setError("email", { message: byField.email });
        if (other.length) setFailure({ title: other.join(" "), detail: "", reference: null });
      } else {
        if (error instanceof ApiError && error.status === 429) {
          countdown.start(error.retryAfter ?? 0);
        }
        setFailure(describeError(error));
      }
      form.setFocus("email");
    }
  });

  if (accepted) {
    return (
      <div className="space-y-5">
        <FormMessage tone="success" title="Check your email">
          <p>{accepted}</p>
          <p>The link expires after a short time and can be used once.</p>
        </FormMessage>
        <Button asChild variant="outline" className="w-full">
          <Link href="/sign-in">Back to sign in</Link>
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
      <TextField
        control={form.control}
        name="email"
        label="Email"
        type="email"
        inputMode="email"
        autoComplete="email"
        autoCapitalize="none"
        spellCheck={false}
      />
      <Button type="submit" className="w-full" disabled={isSubmitting || waiting}>
        {isSubmitting ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
        {isSubmitting
          ? "Sending…"
          : waiting
            ? `Try again in ${formatWait(countdown.remaining)}`
            : "Send reset link"}
      </Button>
    </CredentialForm>
  );
}
