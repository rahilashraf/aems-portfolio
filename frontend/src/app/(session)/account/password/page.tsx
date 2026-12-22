import { AccountFrame } from "@/components/account/account-frame";
import { ChangePasswordForm } from "@/components/account/change-password-form";

export const metadata = { title: "Password" };

export default function PasswordPage() {
  return (
    <AccountFrame
      title="Password"
      description="Change the password you use to sign in. Every other device will be signed out."
    >
      <ChangePasswordForm />
    </AccountFrame>
  );
}
