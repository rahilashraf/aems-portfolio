"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, MonitorSmartphone } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { describeError, type DescribedError } from "@/components/auth/describe-error";
import { FormMessage } from "@/components/auth/form-message";
import { ErrorState } from "@/components/feedback/error-state";
import { LoadingState } from "@/components/feedback/loading-state";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { listSessions, revokeOtherSessions } from "@/lib/api/endpoints";
import { SessionEndedError, errorReference } from "@/lib/api/errors";
import { queryKeys } from "@/lib/api/query";
import { type AuthSession } from "@/lib/api/schemas";
import { cn } from "@/lib/utils";

const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function formatTime(value: string): string {
  return when.format(new Date(value));
}

/**
 * The signed-in user's active sessions (R1b), as the API reports them: when each started, was
 * last refreshed and expires, the IP address and browser user agent recorded at sign-in. Nothing
 * is derived or guessed (no device names or locations), and no token or session secret is ever
 * part of the response.
 */
export function SessionList() {
  const queryClient = useQueryClient();
  const sessions = useQuery({
    queryKey: queryKeys.sessions(),
    queryFn: ({ signal }) => listSessions(signal),
  });
  const [confirming, setConfirming] = useState(false);
  const [failure, setFailure] = useState<DescribedError | null>(null);

  const revoke = useMutation({
    mutationFn: revokeOtherSessions,
    onMutate: () => setFailure(null),
    onSuccess: ({ revoked }) => {
      setConfirming(false);
      toast.success(
        revoked === 0
          ? "No other sessions were signed in."
          : `Signed out ${revoked} other ${revoked === 1 ? "session" : "sessions"}.`,
      );
    },
    onError: (error) => {
      setConfirming(false);
      if (error instanceof SessionEndedError) return;
      setFailure(describeError(error));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.sessions() }),
  });

  if (sessions.isPending) return <LoadingState variant="card" rows={2} label="Loading sessions" />;
  if (sessions.isError) {
    return (
      <ErrorState
        title="Sessions couldn't be loaded"
        description="Check your connection and try again."
        requestId={errorReference(sessions.error)}
        onRetry={() => void sessions.refetch()}
      />
    );
  }

  const { results, count } = sessions.data;
  const others = results.filter((session) => !session.current).length;
  const hasOthers = others > 0 || count > results.length;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {count === 1 ? "1 active session." : `${count} active sessions.`}
          {count > results.length ? ` Showing the ${results.length} most recent.` : null}
        </p>
        <AlertDialog
          open={confirming}
          onOpenChange={(open) => {
            if (!revoke.isPending) setConfirming(open);
          }}
        >
          <AlertDialogTrigger asChild>
            <Button variant="outline" disabled={!hasOthers || revoke.isPending}>
              Sign out other sessions
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Sign out other sessions?</AlertDialogTitle>
              <AlertDialogDescription>
                Every other browser and device signed in to your account will be signed out. This
                browser stays signed in.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={revoke.isPending}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={revoke.isPending}
                onClick={(event) => {
                  // Keep the dialog open until the API answers.
                  event.preventDefault();
                  revoke.mutate();
                }}
              >
                {revoke.isPending ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                {revoke.isPending ? "Signing out…" : "Sign out other sessions"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
      {failure ? (
        <FormMessage
          tone="error"
          title="Other sessions couldn't be signed out"
          reference={failure.reference}
        >
          <p>{failure.detail}</p>
        </FormMessage>
      ) : null}
      <ul className="grid gap-4" aria-label="Active sessions">
        {results.map((session) => (
          <SessionItem key={session.id} session={session} />
        ))}
      </ul>
    </div>
  );
}

function SessionItem({ session }: { session: AuthSession }) {
  return (
    <li
      className={cn(
        "rounded-lg border bg-card p-4 text-card-foreground sm:p-5",
        session.current && "border-primary/50",
      )}
      aria-current={session.current ? "true" : undefined}
    >
      <div className="flex flex-wrap items-center gap-2">
        <MonitorSmartphone className="size-4 text-muted-foreground" aria-hidden="true" />
        <h2 className="text-base font-medium">
          {session.current ? "This browser" : `Signed in ${formatTime(session.created_at)}`}
        </h2>
        {session.current ? <Badge>Current session</Badge> : null}
      </div>
      <dl className="mt-4 grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
        <Detail term="Signed in">{formatTime(session.created_at)}</Detail>
        <Detail term="Last refreshed">{formatTime(session.last_rotated_at)}</Detail>
        <Detail term="Expires">{formatTime(session.expires_at)}</Detail>
        <Detail term="IP address at sign-in">{session.created_ip ?? "Not recorded"}</Detail>
        <Detail term="Browser (user agent at sign-in)" wide>
          {session.user_agent ? (
            <span className="font-mono text-xs break-all">{session.user_agent}</span>
          ) : (
            "Not recorded"
          )}
        </Detail>
      </dl>
    </li>
  );
}

function Detail({
  term,
  wide,
  children,
}: {
  term: string;
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("min-w-0 space-y-0.5", wide && "sm:col-span-2")}>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}
