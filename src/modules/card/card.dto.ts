import * as v from "valibot";
import { COLOR_KEYS } from "../../common/colors/color.constant";
import { errorApiSchema } from "../../common/swagger/error-response";
import type { SchemaObject } from "../../common/swagger/schema";
import { LABEL_GROUPS, SORT_OPTIONS } from "./card.type";

export const uuidParamSchema = v.pipe(v.string(), v.uuid());

/** 쿼리 파라미터는 문자열로 들어오므로 숫자 변환을 포함한다. */
const coordinateSchema = (min: number, max: number, label: string) =>
  v.pipe(
    v.string(),
    v.regex(/^-?\d+(\.\d+)?$/, `${label}는 숫자여야 합니다.`),
    v.transform(Number),
    v.minValue(min),
    v.maxValue(max),
    v.description("sort=nearby일 때 필수"),
  );

/**
 * `sort`는 후보 집합을 좁히는 필터다. 기본값은 `ggukPick`.
 * `nearby`는 요청 유저 위치를 기준으로 하므로 좌표가 함께 와야 한다.
 */
export const listCardsQuerySchema = v.pipe(
  v.object({
    sort: v.optional(
      v.pipe(
        v.picklist(SORT_OPTIONS),
        v.description("기본값은 ggukPick. nearby는 lat·lng가 필요."),
      ),
      "ggukPick",
    ),
    lat: v.optional(coordinateSchema(-90, 90, "lat")),
    lng: v.optional(coordinateSchema(-180, 180, "lng")),
  }),
  v.check(
    (query) =>
      query.sort !== "nearby" ||
      (query.lat !== undefined && query.lng !== undefined),
    "sort=nearby는 lat·lng가 필요합니다.",
  ),
);

export type ListCardsQuery = v.InferOutput<typeof listCardsQuerySchema>;

const placeSchema: SchemaObject = {
  type: "object",
  properties: {
    id: { type: "string", format: "uuid" },
    provider: { type: "string", enum: ["kakao", "google"] },
    providerPlaceId: { type: "string" },
    name: { type: "string" },
    address: { type: "string" },
    city: { type: "string", nullable: true },
    district: { type: "string", nullable: true },
    lat: { type: "number" },
    lng: { type: "number" },
    category: { type: "string", nullable: true },
    phone: { type: "string", nullable: true },
    mapUrl: { type: "string", nullable: true },
  },
};

const cardSchema: SchemaObject = {
  type: "object",
  required: [
    "id",
    "roomId",
    "place",
    "images",
    "createdBy",
    "commentCount",
    "createdAt",
    "labelGroup",
  ],
  properties: {
    id: { type: "string", format: "uuid" },
    roomId: { type: "string", format: "uuid" },
    place: placeSchema,
    images: { type: "array", items: { type: "string" } },
    createdBy: {
      type: "object",
      nullable: true,
      properties: {
        userId: { type: "string", format: "uuid" },
        nickname: { type: "string" },
        avatar: {
          type: "object",
          nullable: true,
          properties: { color: { type: "string" } },
        },
      },
    },
    commentCount: {
      type: "integer",
      minimum: 0,
      description: "삭제되지 않은 코멘트 수",
    },
    createdAt: { type: "string", format: "date-time" },
    labelGroup: { type: "string", enum: [...LABEL_GROUPS] },
  },
};

const cardRoomApiSchema: SchemaObject = {
  type: "object",
  description:
    "홈 헤더(방 캐릭터·뱃지)용 방 메타. 캐릭터 이미지는 color에서 파생되는 클라이언트 번들 에셋이다.",
  properties: {
    id: { type: "string", format: "uuid" },
    type: { type: "string", enum: ["personal", "shared"] },
    name: { type: "string", example: "맛집 탐방" },
    color: { type: "string", enum: [...COLOR_KEYS], example: "red" },
  },
};

export const cardListResponseApiSchema: SchemaObject = {
  type: "object",
  properties: {
    data: {
      type: "object",
      properties: {
        room: cardRoomApiSchema,
        cards: { type: "array", maxItems: 10, items: cardSchema },
      },
    },
  },
};

export const errorResponseApiSchema = errorApiSchema();
