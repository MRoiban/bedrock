export class AdminError extends Error {
  constructor(readonly code: string, message: string, readonly hint: string,
    readonly recovery: Record<string, unknown> = {}, readonly uncertain = false) { super(message); }
}
export const invalid = (message: string): never => { throw new AdminError("INVALID_ARGS", message, "Run bun run admin describe --json for commands, arguments, flags and effects."); };
export const fail = (code: string, message: string, hint: string): never => { throw new AdminError(code, message, hint); };
