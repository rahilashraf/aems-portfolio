"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Seconds left before a rate-limited action may be tried again, from the API's `Retry-After`
 * (R1b). Counts down once per second and reaches 0 when the wait is over.
 */
export function useRetryCountdown(): { remaining: number; start: (seconds: number) => void } {
  const [until, setUntil] = useState<number | null>(null);
  const [remaining, setRemaining] = useState(0);

  useEffect(() => {
    if (until === null) return;
    const tick = () => {
      const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      setRemaining(left);
      if (left === 0) setUntil(null);
    };
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [until]);

  const start = useCallback((seconds: number) => {
    if (seconds <= 0) return;
    // Disable the action in the same render as the error that explains it.
    setRemaining(Math.ceil(seconds));
    setUntil(Date.now() + seconds * 1000);
  }, []);

  return { remaining, start };
}

/** "45 seconds", "1 minute", "3 minutes". */
export function formatWait(seconds: number): string {
  if (seconds < 60) return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}
