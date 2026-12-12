"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

import { describeError, type DescribedError } from "@/components/auth/describe-error";
import { FormMessage } from "@/components/auth/form-message";
import { PASSWORD_HINT } from "@/components/auth/reset-password-form";
import { CredentialForm } from "@/components/form/credential-form";
import { PasswordField } from "@/components/form/password-field";
import { Button } from "@/components/ui/button";
import { changePassword } from "@/lib/api/endpoints";
import { ApiError, SessionEndedError } from "@/lib/api/errors";
import { PASSWORD_FIELD_MESSAGES, splitFieldErrors } from "@/lib/api/form-errors";
import { queryKeys } from "@/lib/api/query";
import { useSession } from "@/lib/auth/session";
import { formatWait, useRetryCountdown } from "@/lib/hooks/use-retry-countdown";

const schema = z
  .object({
    current_password: z.string().min(1, "Enter your current password."),
    new_password: z.string().min(1, "Enter a new password."),
    confirm_password: z.string().min(1, "Enter the new password again."),
  })
  .refine((values) => values.new_password === values.confirm_password, {
    message: "The passwords don't match.",
    path: ["confirm_password"],
  });
type Values = z.input<typeof schema>;
const FIELDS = ["current_password", "new_password"] as const;

/**
 * Change password (R1b). The backend checks the current password and its own password rules,
 * then revokes every session of the account and issues a new one for this browser; the new access
 * token is adopted here and the new refresh cookie is set by the response.
 */
export function ChangePasswordForm() {
  const { adoptToken } = useSession();
  const queryClient = useQueryClient();
  const [failure, setFailure] = useState<DescribedError | null>(null);
  const [changed, setChanged] = useState(false);
  const countdown = useRetryCountdown();
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { current_password: "", new_password: "", confirm_password: "" },
  });
  const { isSubmitting } = form.formState;

  const onSubmit = form.handleSubmit(async (values) => {
    setFailure(null);
    setChanged(false);
    try {
      const token = await changePassword({
        current_password: values.current_password,
        new_password: values.new_password,
      });
      adoptToken(token);
      form.reset();
      setChanged(true);
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessions() });
    } catch (error) {
      if (error instanceof SessionEndedError) return; // signed out meanwhile: the gate takes over
      if (error instanceof ApiError && error.status === 400 && error.fieldErrors.length) {
        const { byField, other } = splitFieldErrors(error.fieldErrors, FIELDS);
        for (const name of FIELDS) {
          if (byField[name]) form.setError(name, { message: PASSWORD_FIELD_MESSAGES[name] });
        }
        if (byField.current_password) form.resetField("current_password", { keepError: true });
        if (other.length) setFailure({ title: other.join(" "), detail: "", reference: null });
        form.setFocus(byField.current_password ? "current_password" : "new_password");
        return;
      }
      if (error instanceof ApiError && error.status === 429) {
        countdown.start(error.retryAfter ?? 0);
      }
      setFailure(describeError(error));
    }
  });

  const waiting = countdown.remaining > 0;
  return (
    <CredentialForm
      onSubmit={onSubmit}
      className="max-w-md space-y-5"
      aria-busy={isSubmitting || undefined}
    >
      {changed ? (
        <FormMessage tone="success" title="Your password has been changed">
          <p>You&apos;ve been signed out on every other device. This browser stays signed in.</p>
        </FormMessage>
      ) : null}
      {failure ? (
        <FormMessage tone="error" title={failure.title} reference={failure.reference}>
          {failure.detail ? <p>{failure.detail}</p> : null}
        </FormMessage>
      ) : null}
      <PasswordField
        control={form.control}
        name="current_password"
        label="Current password"
        autoComplete="current-password"
      />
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
      <Button type="submit" disabled={isSubmitting || waiting}>
        {isSubmitting ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
        {isSubmitting
          ? "Changing password…"
          : waiting
            ? `Try again in ${formatWait(countdown.remaining)}`
            : "Change password"}
      </Button>
    </CredentialForm>
  );
}
