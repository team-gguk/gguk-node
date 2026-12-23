import { toJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { COLOR_KEYS } from "../../common/colors/color.constant";
import type { SchemaObject } from "../../common/swagger/schema";
import { maxGraphemes } from "../../common/text/grapheme";

export const uuidParamSchema = v.pipe(v.string(), v.uuid());

/**
 * 방 이름 정책(기획 확정): 한글(완성형·자모 단독)·영문·숫자·공백만,
 * 최대 15자(grapheme)·중복 허용·앞뒤 공백 제거.
 * 문자 제한 덕에 15자는 rooms.name varchar(20) 한도 안에 항상 든다.
 */
const roomNameSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1, "방 이름을 입력해 주세요."),
  v.regex(
    /^[가-힣ㄱ-ㅎㅏ-ㅣA-Za-z0-9 ]+$/,
    "방 이름은 한글/영문/숫자/공백만 사용할 수 있습니다.",
  ),
  maxGraphemes(15, "방 이름은 15자 이하여야 합니다."),
);

/**
 * 방 설명: 30자(grapheme) 이내 (기획 확정 — 클라이언트 카운터와 동일 단위).
 * 앞뒤 공백 제거 후 빈 문자열은 null로 정규화한다 — ""와 null이 DB에 섞이지 않게 한다
 * (안드가 공백 설명을 날것으로 보내면 서버 trim 뒤 ""로 남던 구멍).
 */
const roomDescriptionSchema = v.nullable(
  v.pipe(
    v.string(),
    v.trim(),
    maxGraphemes(30, "방 설명은 30자 이하여야 합니다."),
    v.transform((value) => (value === "" ? null : value)),
  ),
);

/** 색상은 확정 팔레트 키(13색)만 허용한다. 실제 색 매핑은 클라이언트 담당. */
const roomColorSchema = v.picklist(
  COLOR_KEYS,
  "색상은 팔레트 키 중 하나여야 합니다.",
);

export const createRoomRequestSchema = v.object({
  name: roomNameSchema,
  description: v.optional(roomDescriptionSchema),
  // QA 스펙 FR-006/TS-007: 대표 색상 미선택 시 회색 적용. 생략 가능하며 생략 시
  // SHARED_ROOM_DEFAULT_COLOR("gray")로 저장된다 (하위호환: "gray" 명시 전송도 그대로 허용).
  // description은 생성 문서(/api-docs)에 기본값 안내를 노출하기 위한 것으로 검증을 바꾸지 않는다.
  color: v.optional(
    v.pipe(roomColorSchema, v.description("생략 시 회색(gray)이 적용된다.")),
  ),
});

export type CreateRoomRequest = v.InferOutput<typeof createRoomRequestSchema>;

export const updateRoomRequestSchema = v.pipe(
  v.object({
    name: v.optional(roomNameSchema),
    description: v.optional(roomDescriptionSchema),
    color: v.optional(roomColorSchema),
  }),
  v.check(
    (input) =>
      input.name !== undefined ||
      input.description !== undefined ||
      input.color !== undefined,
    "수정할 필드가 최소 하나 필요합니다.",
  ),
);

export type UpdateRoomRequest = v.InferOutput<typeof updateRoomRequestSchema>;

export const transferOwnerRequestSchema = v.object({
  nextOwnerId: uuidParamSchema,
});

export type TransferOwnerRequest = v.InferOutput<
  typeof transferOwnerRequestSchema
>;

/** 쿼리 파라미터는 문자열로 들어오므로 boolean은 "true"/"false"를 변환한다. */
export const listRoomsQuerySchema = v.object({
  showHasPlaceId: v.optional(
    v.pipe(
      uuidParamSchema,
      v.description(
        "장소 UUID. 지정하면 각 방의 hasPlace와 matchedPinId를 반환한다. 꾹 게스트에게는 개인방에만 두 필드를 포함한다.",
      ),
    ),
  ),
  showUsers: v.optional(
    v.pipe(
      v.picklist(["true", "false"]),
      v.transform((value) => value === "true"),
      v.description("true면 각 방의 멤버 목록(users)을 함께 반환한다."),
    ),
  ),
});

export type ListRoomsQuery = v.InferOutput<typeof listRoomsQuerySchema>;

export const createRoomRequestApiSchema = toJsonSchema(
  createRoomRequestSchema,
  { errorMode: "ignore" },
) as SchemaObject;

export const updateRoomRequestApiSchema = toJsonSchema(
  updateRoomRequestSchema,
  { errorMode: "ignore" },
) as SchemaObject;

export const transferOwnerRequestApiSchema = toJsonSchema(
  transferOwnerRequestSchema,
  { errorMode: "ignore" },
) as SchemaObject;

const roomSchema: SchemaObject = {
  type: "object",
  properties: {
    id: { type: "string", format: "uuid" },
    type: { type: "string", enum: ["personal", "shared"] },
    name: { type: "string", example: "맛집 탐방" },
    description: { type: "string", nullable: true },
    color: {
      type: "string",
      enum: [...COLOR_KEYS],
      example: "red",
      description:
        "팔레트 색상 키(13색, snake_case). 실제 색 매핑은 클라이언트 담당, 개인방 기본은 gray.",
    },
    ownerId: { type: "string", format: "uuid" },
    createdAt: { type: "string", format: "date-time" },
  },
};

const roomMemberSchema: SchemaObject = {
  type: "object",
  properties: {
    userId: { type: "string", format: "uuid" },
    nickname: { type: "string" },
    avatar: {
      type: "object",
      nullable: true,
      properties: { color: { type: "string", example: "red" } },
    },
    isOwner: { type: "boolean" },
    joinedAt: { type: "string", format: "date-time" },
  },
};

const roomSummarySchema: SchemaObject = {
  type: "object",
  required: [
    "id",
    "type",
    "name",
    "description",
    "color",
    "ownerId",
    "createdAt",
    "pinCount",
    "memberCount",
    "lastSavedAt",
    "commentCount",
    "thumbnailList",
  ],
  properties: {
    ...roomSchema.properties,
    pinCount: { type: "integer" },
    memberCount: { type: "integer" },
    lastSavedAt: {
      type: "string",
      format: "date-time",
      nullable: true,
      description:
        "활성 핀 중 최신 저장 시각. 핀이 없으면 null (방 리스트 '최근 저장 순' 원천).",
    },
    commentCount: {
      type: "integer",
      description: "방 내 활성 코멘트 수 (방 리스트 '코멘트 순' 원천).",
    },
    thumbnailList: {
      type: "array",
      items: { type: "string" },
      description:
        "최근 핀 최대 4개의 장소 대표 이미지 URL(최신순). 저장된 핀이 없으면 방 대표 색상 키 1개.",
    },
    hasPlace: {
      type: "boolean",
      nullable: true,
      description:
        "showHasPlaceId로 지정한 장소의 저장 여부. 꾹 게스트의 공동방에서는 생략한다.",
    },
    matchedPinId: {
      type: "string",
      format: "uuid",
      nullable: true,
      description:
        "showHasPlaceId로 지정한 장소의 활성 핀 UUID. 없으면 null이며 꾹 게스트의 공동방에서는 생략한다.",
    },
    users: {
      type: "array",
      nullable: true,
      description: "?showUsers=true 지정 시에만 포함",
      items: roomMemberSchema,
    },
  },
};

export const roomResponseApiSchema: SchemaObject = {
  type: "object",
  properties: { data: roomSchema },
};

export const roomListResponseApiSchema: SchemaObject = {
  type: "object",
  properties: { data: { type: "array", items: roomSummarySchema } },
};

export const roomDetailResponseApiSchema: SchemaObject = {
  type: "object",
  properties: {
    data: {
      type: "object",
      required: [
        "id",
        "type",
        "name",
        "description",
        "color",
        "ownerId",
        "createdAt",
        "pinCount",
        "memberCount",
        "lastSavedAt",
        "commentCount",
      ],
      properties: {
        ...roomSchema.properties,
        pinCount: { type: "integer" },
        memberCount: { type: "integer" },
        lastSavedAt: {
          type: "string",
          format: "date-time",
          nullable: true,
          description: "활성 핀 중 최신 저장 시각. 핀이 없으면 null.",
        },
        commentCount: {
          type: "integer",
          description: "방 내 활성 코멘트 수.",
        },
      },
    },
  },
};

export const roomMemberListResponseApiSchema: SchemaObject = {
  type: "object",
  properties: { data: { type: "array", items: roomMemberSchema } },
};

export const okResponseApiSchema: SchemaObject = {
  type: "object",
  properties: {
    data: {
      type: "object",
      properties: { ok: { type: "boolean", example: true } },
    },
  },
};

export const errorResponseApiSchema: SchemaObject = {
  type: "object",
  properties: {
    errorCode: { type: "string", example: "OWNER_TRANSFER_REQUIRED" },
    message: { type: "string" },
  },
};
