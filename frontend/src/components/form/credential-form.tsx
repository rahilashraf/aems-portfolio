"use client";

import { type ComponentProps, useSyncExternalStore } from "react";

import { cn } from "@/lib/utils";

const subscribe = () => () => {};

/** False in the server render and while hydrating; true once React owns the page. */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}

/**
 * A form that handles credentials (R1b). Its controls stay disabled until hydration, so nothing
 * can be typed only to be wiped by hydration, and the browser can never submit it natively: a
 * native submission would put the fields in the URL. `method="post"` is defence in depth.
 */
export function CredentialForm({
  className,
  children,
  ...props
}: Omit<ComponentProps<"form">, "method" | "action" | "noValidate">) {
  const hydrated = useHydrated();
  return (
    <form {...props} method="post" noValidate>
      <fieldset disabled={!hydrated} className={cn("min-w-0", className)}>
        {children}
      </fieldset>
    </form>
  );
}
