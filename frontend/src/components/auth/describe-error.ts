import { ApiContractError, ApiError, NetworkError, errorReference } from "@/lib/api/errors";

export interface DescribedError {
  title: string;
  detail: string;
  reference: string | null;
}

/**
 * A safe, generic description of a failed authentication request. Never echoes what the user
 * typed, and never says whether an account exists.
 */
export function describeError(error: unknown): DescribedError {
  if (error instanceof NetworkError) {
    return {
      title: "AEMS couldn't be reached",
      detail: "Check your connection and try again.",
      reference: null,
    };
  }
  if (error instanceof ApiError && error.status === 429) {
    return {
      title: "Too many attempts",
      detail: "Wait a moment before trying again.",
      reference: error.requestId,
    };
  }
  if (error instanceof ApiError || error instanceof ApiContractError) {
    return {
      title: "Something went wrong",
      detail: "Your request couldn't be completed. Try again in a moment.",
      reference: errorReference(error),
    };
  }
  return {
    title: "Something went wrong",
    detail: "Your request couldn't be completed. Try again in a moment.",
    reference: null,
  };
}
