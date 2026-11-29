import { AemsMark } from "@/components/brand/aems-mark";

export const metadata = { title: "Signed out" };

/**
 * Where every ended or missing session lands. Neutral by design: signing in from the web
 * application arrives with FE-2, so there is no action here yet.
 */
export default function SignedOutPage() {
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
          Your AEMS session has ended, or this browser isn&apos;t signed in.
        </p>
        <p className="text-sm text-muted-foreground">
          Signing in from the web application will be available in a later release.
        </p>
      </div>
    </main>
  );
}
