"use client";

import { type ReactNode } from "react";

import { AemsWordmark } from "@/components/brand/aems-mark";
import { type ShellUser } from "@/lib/shell/types";

import { AccountMenu } from "./account-menu";

/**
 * Frame for signed-in pages outside an organization (the organization chooser): wordmark and
 * account menu only. Organization navigation appears once an organization is open.
 */
export function ChooserFrame({ user, children }: { user: ShellUser; children: ReactNode }) {
  return (
    <div className="flex min-h-svh flex-col bg-background">
      <header className="sticky top-0 z-10 flex h-14 items-center justify-between border-b bg-background/95 px-4 backdrop-blur sm:px-6 lg:px-8">
        <AemsWordmark />
        <AccountMenu user={user} variant="header" />
      </header>
      <main id="main" tabIndex={-1} className="flex-1 px-4 py-8 outline-none sm:px-6 lg:px-8">
        <div className="mx-auto w-full max-w-4xl space-y-8">{children}</div>
      </main>
    </div>
  );
}
