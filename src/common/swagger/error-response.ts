import { ApiResponse } from "@nestjs/swagger";
import type { SchemaObject } from "./schema";

/** 엔드포인트별로 나올 수 있는 errorCode를 enum으로 좁혀 문서화한다. */
export function errorApiSchema(...errorCodes: string[]): SchemaObject {
  return {
    type: "object",
    required: ["errorCode", "message"],
    properties: {
      errorCode: {
        type: "string",
        ...(errorCodes.length > 0 && {
          enum: errorCodes,
          example: errorCodes[0],
        }),
      },
      message: { type: "string" },
    },
  };
}

export function ApiError(status: number, ...codes: [string, ...string[]]) {
  return ApiResponse({
    status,
    description: codes.join(" / "),
    schema: errorApiSchema(...codes),
  });
}
