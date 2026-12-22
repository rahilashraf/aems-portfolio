import Link from "next/link";

import { AemsMark } from "@/components/brand/aems-mark";
import { Button } from "@/components/ui/button";
import { withNext } from "@/lib/auth/redirect";

export const metadata = { title: "Signed out" };

/**
 * Where every ended or missing session lands. `?next=` (the page the session ended on) is carried
 * to sign-in, which validates it again; a deliberate sign-out carries none. `?reason=switched`: the
 * browser's session now belongs to another account, so this tab left it (R1b).
 */
export default async function SignedOutPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { next, reason } = await searchParams;
  const signIn = withNext("/sign-in", (Array.isArray(next) ? next[0] : next) ?? "/");
  // Only this one known value changes the text; nothing from the URL is displayed.
  const switched = reason === "switched";
  return (
    <main
      id="main"
      tabIndex={-1}
      className="flex min-h-svh flex-col items-center justify-center gap-6 px-4 text-center outline-none"
    >
      <AemsMark className="size-12" />
      <div className="max-w-md space-y-2">
        <h1 className="text-2xl font-semibold">You&apos;re signed out</h1>
        <p className="text-muted-foreground">
          {switched
            ? "Another account signed in to AEMS in this browser, so this tab was signed out. Sign in again to continue."
            : "Your AEMS session has ended, or this browser isn't signed in."}
        </p>
      </div>
      <Button asChild>
        <Link href={signIn}>Sign in</Link>
      </Button>
    </main>
  );
}
