import { QueryClient } from "@tanstack/react-query";

import { ApiError, NetworkError } from "./errors";

/** Query key factory: every cached API resource is keyed here (cleared on session end). */
export const queryKeys = {
  currentUser: () => ["me"] as const,
  organizations: (page: number, pageSize: number) => ["organizations", { page, pageSize }] as const,
  organization: (id: string) => ["organization", id] as const,
  organizationMembership: (id: string) => ["organization", id, "me"] as const,
  sessions: () => ["me", "sessions"] as const,
};

export const MAX_QUERY_RETRIES = 2;

/**
 * Retry transient failures only: network errors and 5xx, at most twice, for queries. Client
 * errors (4xx, including 401 after the refresh rule and 429) and contract errors never retry.
 */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (failureCount >= MAX_QUERY_RETRIES) return false;
  if (error instanceof NetworkError) return true;
  return error instanceof ApiError && error.status >= 500;
}

export function retryDelay(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, 8000);
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: shouldRetry,
        retryDelay,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
}
