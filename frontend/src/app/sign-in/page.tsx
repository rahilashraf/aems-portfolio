import { AuthFrame } from "@/components/auth/auth-frame";
import { SignInForm } from "@/components/auth/sign-in-form";
import { safeNextPath } from "@/lib/auth/redirect";

export const metadata = { title: "Sign in" };

/** `/sign-in?next=<path>`: `next` is validated here and only a same-origin path is followed. */
export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { next } = await searchParams;
  return (
    <AuthFrame
      title="Sign in to AEMS"
      description="Use the email address and password for your account."
    >
      <SignInForm next={safeNextPath(next)} />
    </AuthFrame>
  );
}
