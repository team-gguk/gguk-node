import type { generateSchema } from "@nestjs/swagger";
import { toJsonSchema } from "@valibot/to-json-schema";
import type * as v from "valibot";

export type SchemaObject = ReturnType<typeof generateSchema>["schema"];

/** Valibot의 검증 규칙 중 OpenAPI 3.0으로 표현 가능한 부분만 문서화한다. */
export function toApiSchema(schema: v.GenericSchema): SchemaObject {
  const result = toJsonSchema(schema, {
    target: "openapi-3.0",
    errorMode: "ignore",
  }) as SchemaObject;
  // 모든 필드가 선택인 객체도 빈 required 배열은 쓸 수 없다.
  if (result.required?.length === 0) delete result.required;
  return result;
}

/** PATCH의 v.check는 자동 변환되지 않는다. 알려진 수정 필드 중 하나 이상 필요하다. */
export function toPatchApiSchema(schema: v.GenericSchema): SchemaObject {
  const result = toApiSchema(schema);
  return {
    ...result,
    anyOf: Object.keys(result.properties ?? {}).map((name) => ({
      required: [name],
    })),
  };
}
