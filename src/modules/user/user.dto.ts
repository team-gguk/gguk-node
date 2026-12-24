import { toJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";
import { COLOR_KEYS } from "../../common/colors/color.constant";
import type { SchemaObject } from "../../common/swagger/schema";
import { identityApiSchema } from "../account/account.dto";

/** 닉네임 정책: 공백 포함 한글/영문 2~15자, 특수문자 불가 (PR 리뷰 확정) */
export const nicknameSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(2, "닉네임은 2자 이상이어야 합니다."),
  v.maxLength(15, "닉네임은 15자 이하여야 합니다."),
  // 안드 스펙 정합: 한글·영문만(공백·숫자·특수문자 불허). 상한 15자는
  // users.nickname varchar(15) DB 계약 — 클라이언트는 상한을 두지 않고
  // 서버 거절을 저장 실패로 노출한다.
  v.regex(/^[가-힣A-Za-z]+$/, "닉네임은 한글/영문만 사용할 수 있습니다."),
);

/** 프로필 아바타. jsonb로 통째 저장하며 color 외 필드는 스키마에 추가해 확장한다. */
export const avatarSchema = v.object({
  // 방 색상과 같은 13색 팔레트 키 — 실제 색 매핑은 클라이언트 담당
  color: v.picklist(COLOR_KEYS, "색상은 팔레트 키 중 하나여야 합니다."),
});

export const registerUserRequestSchema = v.object({
  nickname: nicknameSchema,
  // 닉네임·프로필 이미지는 최초 진입 시 1회 필수 입력(PRD) — 등록에서 avatar 필수
  avatar: avatarSchema,
});

export type RegisterUserRequest = v.InferOutput<
  typeof registerUserRequestSchema
>;

export const updateProfileRequestSchema = v.pipe(
  v.object({
    nickname: v.optional(nicknameSchema),
    avatar: v.optional(avatarSchema),
  }),
  v.check(
    (input) => input.nickname !== undefined || input.avatar !== undefined,
    "수정할 필드가 최소 하나 필요합니다.",
  ),
);

export type UpdateProfileRequest = v.InferOutput<
  typeof updateProfileRequestSchema
>;

export const updatePushTokenRequestSchema = v.object({
  token: v.pipe(v.string(), v.minLength(1, "token이 필요합니다.")),
  // 구버전 앱은 보내지 않으므로 선택 항목이다.
  appVersion: v.optional(
    v.pipe(
      v.string(),
      v.trim(),
      v.minLength(1, "appVersion은 비울 수 없습니다."),
      v.maxLength(32, "appVersion은 32자 이하여야 합니다."),
    ),
  ),
  platform: v.optional(
    v.picklist(["ios", "android"], "platform은 ios 또는 android여야 합니다."),
  ),
});
export type UpdatePushTokenRequest = v.InferOutput<
  typeof updatePushTokenRequestSchema
>;

export const registerUserRequestApiSchema = toJsonSchema(
  registerUserRequestSchema,
  { errorMode: "ignore" },
) as SchemaObject;

export const updateProfileRequestApiSchema = toJsonSchema(
  updateProfileRequestSchema,
  { errorMode: "ignore" },
) as SchemaObject;

export const updatePushTokenRequestApiSchema = toJsonSchema(
  updatePushTokenRequestSchema,
  { errorMode: "ignore" },
) as SchemaObject;

const userSchema: SchemaObject = {
  type: "object",
  properties: {
    id: { type: "string", format: "uuid" },
    nickname: { type: "string", example: "꾹이" },
    avatar: {
      type: "object",
      nullable: true,
      properties: {
        color: { type: "string", enum: [...COLOR_KEYS], example: "red" },
      },
    },
    createdAt: { type: "string", format: "date-time" },
    identities: {
      type: "array",
      maxItems: 3,
      description:
        "연결된 로그인 수단. 제공자별 최대 한 개다. 게스트와 구버전 앱의 익명 유저는 빈 배열이고, " +
        "앱은 빈 배열이면 게스트로 본다.",
      items: identityApiSchema,
    },
  },
};

export const userResponseApiSchema: SchemaObject = {
  type: "object",
  properties: { data: userSchema },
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
    errorCode: { type: "string", example: "USER_ALREADY_REGISTERED" },
    message: { type: "string" },
  },
};
