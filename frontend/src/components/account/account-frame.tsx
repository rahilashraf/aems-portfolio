"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, type ReactNode } from "react";

import { PageHeader } from "@/components/page/page-header";
import { ChooserFrame } from "@/components/shell/chooser-frame";
import { useCurrentUser } from "@/lib/auth/session";
import { documentTitle } from "@/lib/navigation/breadcrumbs";
import { shellUser } from "@/lib/shell/from-api";
import { cn } from "@/lib/utils";

export const ACCOUNT_PAGES = [
  { href: "/account/password", label: "Password" },
  { href: "/account/sessions", label: "Sessions" },
] as const;

/**
 * Frame for the signed-in account pages (R1b): the organization-less header with the account
 * menu, a way back to the application, and navigation between the account pages. Account pages
 * concern the user only, never an organization.
 */
export function AccountFrame({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  const user = useCurrentUser();
  const pathname = usePathname();

  useEffect(() => {
    document.title = documentTitle(title);
  }, [title]);

  return (
    <ChooserFrame user={shellUser(user)}>
      <div className="space-y-6">
        <Link
          href="/"
          className="inline-flex items-center gap-1.5 rounded-sm text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Back to AEMS
        </Link>
        <PageHeader title={title} description={description} className="border-b-0 pb-0" />
        <nav aria-label="Account">
          <ul className="flex gap-1 border-b">
            {ACCOUNT_PAGES.map((page) => {
              const current = pathname === page.href || pathname === `${page.href}/`;
              return (
                <li key={page.href}>
                  <Link
                    href={page.href}
                    aria-current={current ? "page" : undefined}
                    className={cn(
                      "-mb-px inline-flex h-10 items-center border-b-2 px-3 text-sm font-medium transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none",
                      current
                        ? "border-primary text-foreground"
                        : "border-transparent text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {page.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
        {children}
      </div>
    </ChooserFrame>
  );
}
