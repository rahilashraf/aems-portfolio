import { CircleAlert, CircleCheck } from "lucide-react";
import { type ReactNode } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

/**
 * A form-level outcome (R1b): an error the user can act on, or a confirmation. Rendered as an
 * alert so screen readers announce it when it appears; it never contains credentials.
 */
export function FormMessage({
  tone,
  title,
  children,
  reference,
}: {
  tone: "error" | "success";
  title: string;
  children?: ReactNode;
  /** The request id to quote to support, when the server gave one. */
  reference?: string | null;
}) {
  const Icon = tone === "error" ? CircleAlert : CircleCheck;
  return (
    <Alert variant={tone === "error" ? "destructive" : "default"}>
      <Icon aria-hidden="true" />
      <AlertTitle className="line-clamp-none">{title}</AlertTitle>
      {children || reference ? (
        <AlertDescription>
          {children}
          {reference ? <p className="text-xs">Reference: {reference}</p> : null}
        </AlertDescription>
      ) : null}
    </Alert>
  );
}
