/** Only retain diagnostic fields, never arbitrary response/config/validation payloads. */
export function serializeLogError(input: unknown): unknown {
  // pino-http may pass a pre-serialized error; recover its original non-enumerable raw value.
  const raw =
    input && typeof input === "object" && "raw" in input ? input.raw : input;
  return serialize(raw, new WeakSet<object>());
}

function serialize(value: unknown, seen: WeakSet<object>): unknown {
  if (!(value instanceof Error)) return { type: "NonError" };
  if (seen.has(value)) return { type: "CircularError" };
  seen.add(value);
  const err = value as Error & {
    status?: unknown;
    statusCode?: unknown;
    syscall?: unknown;
    errno?: unknown;
    port?: unknown;
    code?: unknown;
    errorCode?: unknown;
    retryable?: unknown;
    fieldPaths?: unknown;
  };
  const result = {
    type: err.name === "Error" ? err.constructor.name : err.name,
    status: typeof err.status === "number" ? err.status : undefined,
    statusCode: typeof err.statusCode === "number" ? err.statusCode : undefined,
    syscall: typeof err.syscall === "string" ? err.syscall : undefined,
    errno:
      typeof err.errno === "number" || typeof err.errno === "string"
        ? err.errno
        : undefined,
    port: typeof err.port === "number" ? err.port : undefined,
    message: err.message,
    stack: err.stack,
    code: typeof err.code === "string" ? err.code : undefined,
    errorCode: typeof err.errorCode === "string" ? err.errorCode : undefined,
    retryable: typeof err.retryable === "boolean" ? err.retryable : undefined,
    fieldPaths: Array.isArray(err.fieldPaths)
      ? err.fieldPaths.filter(
          (path): path is string => typeof path === "string",
        )
      : undefined,
    cause: err.cause !== undefined ? serialize(err.cause, seen) : undefined,
    aggregateErrors:
      err instanceof AggregateError
        ? err.errors.map((child: unknown) => serialize(child, seen))
        : undefined,
  };
  seen.delete(value);
  return result;
}
