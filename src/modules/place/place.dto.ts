import * as v from "valibot";
import { type SchemaObject, toApiSchema } from "../../common/swagger/schema";

export const createPlaceRequestSchema = v.object({
  url: v.pipe(v.string(), v.url(), v.regex(/instagram\.com/)),
});

export type CreatePlaceRequest = v.InferOutput<typeof createPlaceRequestSchema>;

export const createPlaceRequestApiSchema = toApiSchema(
  createPlaceRequestSchema,
);

export const acceptedResponseApiSchema: SchemaObject = {
  type: "object",
  properties: {
    data: {
      type: "object",
      properties: {
        ok: { type: "boolean", example: true },
      },
      required: ["ok"],
    },
  },
  required: ["data"],
};

export const errorResponseApiSchema: SchemaObject = {
  type: "object",
  properties: {
    errorCode: { type: "string", example: "ENQUEUE_FAILED" },
    message: { type: "string", example: "작업을 큐에 등록하지 못했습니다." },
  },
};
