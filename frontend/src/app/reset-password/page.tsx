import { type Metadata } from "next";

import { AuthFrame } from "@/components/auth/auth-frame";
import { ResetPasswordForm } from "@/components/auth/reset-password-form";

/**
 * `/reset-password#uid=…&token=…`: the link's credentials are in the fragment, which never reaches
 * a server; the page sends no Referer at all as defence in depth.
 */
export const metadata: Metadata = { title: "Choose a new password", referrer: "no-referrer" };

export default function ResetPasswordPage() {
  return (
    <AuthFrame title="Choose a new password">
      <ResetPasswordForm />
    </AuthFrame>
  );
}
