export interface HandlerResult {
  requestId: string;
  body?: Record<string, unknown>;
  error?: string;
  errorKind?: "client" | "upstream" | "capExceeded" | "notConfigured" | "robotsDisallowed";
  /** Stable name for the error, such as `fetch_failed`. Unlike the text of `error`,
   *  it is safe to branch on. */
  code?: string;
  /** The original error when `error` hides its details. For logs; never send it. */
  cause?: unknown;
}

export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
