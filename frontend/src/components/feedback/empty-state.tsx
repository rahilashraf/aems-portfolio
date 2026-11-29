import { type LucideIcon } from "lucide-react";
import { type ReactNode } from "react";

import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";

interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  description?: ReactNode | undefined;
  /** A real, working action only (never a placeholder). */
  action?: ReactNode | undefined;
  className?: string | undefined;
  /** Render the title as a heading, e.g. "h1" when the empty state is the whole page. */
  headingLevel?: "h1" | "h2" | undefined;
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  className,
  headingLevel,
}: EmptyStateProps) {
  const Heading = headingLevel;
  return (
    <Empty className={className}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle>{Heading ? <Heading>{title}</Heading> : title}</EmptyTitle>
        {description ? <EmptyDescription>{description}</EmptyDescription> : null}
      </EmptyHeader>
      {action ? <EmptyContent>{action}</EmptyContent> : null}
    </Empty>
  );
}
