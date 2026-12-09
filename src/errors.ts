/** Error types shared by the client and the tools (named after the Python server's, whose names show in messages). */

/** A bad tool argument or an unusable reply: the message goes to the agent as is. */
export class ValueError extends Error {
  override name = "ValueError";
}

/** A deadline passed (one request, a tool call, a follow-up step or startup). */
export class TimeoutError extends Error {
  override name = "TimeoutError";
  constructor() {
    super("");
  }
}

/** The request never got an HTTP reply (DNS, TLS, connection). `kind` names the failure. */
export class TransportError extends Error {
  override name = "TransportError";
  readonly kind: string;
  constructor(error: unknown) {
    const e = error as { message?: string; name?: string; cause?: { message?: string; code?: string; name?: string } };
    const cause = e?.cause;
    super(cause?.message ? `${e.message}: ${cause.message}` : String(e?.message ?? error));
    this.kind = cause?.code ?? (cause?.name && cause.name !== "Error" ? cause.name : undefined) ?? e?.name ?? "Error";
  }
}

/** `str(exc) or type(exc).__name__`. */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.toString === Error.prototype.toString ? error.message || error.name : String(error);
  return String(error);
}
