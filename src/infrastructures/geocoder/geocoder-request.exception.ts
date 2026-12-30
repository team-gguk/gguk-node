import { AppException } from "../../common/exceptions/app.exception";

export interface GeocoderRequestDiagnostics {
  readonly endpoint: string;
  readonly query: string | null;
  readonly durationMs: number;
  readonly timeoutMs: number;
  readonly timedOut: boolean;
  readonly httpStatus?: number;
}

/** 요청 진단 정보만 전달하고, 로그는 실패를 소비하는 계층에서 한 번 남긴다. */
export class GeocoderRequestException extends AppException {
  constructor(
    error: AppException,
    readonly diagnostics: GeocoderRequestDiagnostics,
  ) {
    super(error.errorCode, error.message, error.getStatus(), {
      retryable: error.retryable,
      cause: error.cause,
    });
  }
}

export function geocoderFailureOptions(
  results: readonly PromiseSettledResult<unknown>[],
  message: string,
) {
  const errors: unknown[] = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  return {
    cause: new AggregateError(errors, message),
    retryable: errors.some((error) =>
      error instanceof AppException
        ? (error.retryable ?? error.getStatus() >= 500)
        : true,
    ),
  };
}
