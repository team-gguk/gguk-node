import { expect, it } from "bun:test";
import * as v from "valibot";
import { toPatchApiSchema } from "./schema";

it("toPatchApiSchema는 선택 필드 중 하나 이상을 요구하는 anyOf를 생성한다", () => {
  const schema = toPatchApiSchema(
    v.object({
      title: v.optional(v.string()),
      count: v.optional(v.number()),
    }),
  );

  expect(schema.required).toBeUndefined();
  expect(schema.anyOf).toEqual([
    { required: ["title"] },
    { required: ["count"] },
  ]);
});
