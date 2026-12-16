import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import SwaggerParser from "@apidevtools/swagger-parser";
import type { INestApplication } from "@nestjs/common";
import type { OpenAPIObject } from "@nestjs/swagger";
import { Test } from "@nestjs/testing";
import { AppModule } from "../src/app.module";
import { createApiDocument } from "../src/common/swagger/document";
import { withFakeTokenVerifier } from "./auth";
import { startApp } from "./start-app";

let app: INestApplication;
let document: OpenAPIObject;

beforeAll(async () => {
  ({ app } = await startApp(
    withFakeTokenVerifier(Test.createTestingModule({ imports: [AppModule] })),
  ));
  document = createApiDocument(app);
});

afterAll(async () => {
  await app.close();
});

function jsonSchema(schema: object) {
  return { content: { "application/json": { schema } } };
}

describe("Swagger API 계약", () => {
  it("서버가 내보내는 전체 문서가 OpenAPI 3.0 규격을 만족한다", async () => {
    expect(document.openapi).toStartWith("3.0.");
    // SwaggerParser가 참조를 풀면서 원본을 변경하지 않도록 실제 전송하는 JSON을 검증한다.
    await SwaggerParser.validate(JSON.parse(JSON.stringify(document)), {
      resolve: { external: false },
    });
  });

  it("헬스 체크와 비동기 작업의 HTTP 응답 본문을 구분한다", () => {
    for (const path of ["/health", "/health/keep-alive"]) {
      const responses = document.paths[path].get?.responses;
      expect(responses?.[200]).toMatchObject(
        jsonSchema({
          required: ["data"],
          properties: { data: { properties: { status: { enum: ["ok"] } } } },
        }),
      );
      expect(responses?.[503]).toMatchObject(
        jsonSchema({ required: ["errorCode", "message"] }),
      );
    }
    expect(
      document.paths["/api/v1/rooms/pins"].post?.responses[202],
    ).toMatchObject(
      jsonSchema({
        properties: { data: { properties: { ok: { type: "boolean" } } } },
      }),
    );
    for (const path of [
      "/api-internal/v1/tasks/pins",
      "/api-internal/v1/schedules/top-commented-reminders",
    ]) {
      const responses = document.paths[path].post?.responses;
      expect(responses?.[204]).toBeDefined();
      expect(responses?.[401]).toBeDefined();
      expect(responses?.[503]).toBeDefined();
    }
  });

  it("모든 작업에 성공 응답이 남아 있다", () => {
    for (const [path, item] of Object.entries(document.paths)) {
      for (const method of ["get", "post", "put", "patch", "delete"] as const) {
        const operation = item[method];
        if (!operation) continue;
        expect(
          Object.keys(operation.responses).some((code) => code.startsWith("2")),
          `${method} ${path}`,
        ).toBe(true);
      }
    }
  });

  it("코멘트 조회·작성·삭제는 공통 인증 가드의 401 코드를 사용한다", () => {
    const path = "/api/v1/pins/{pinId}/comments";
    for (const operation of [
      document.paths[path].get,
      document.paths[path].post,
      document.paths[`${path}/{commentId}`].delete,
    ]) {
      expect(operation?.responses[401]).toMatchObject(
        jsonSchema({
          properties: {
            errorCode: {
              enum: ["UNAUTHORIZED", "TOKEN_EXPIRED", "USER_NOT_REGISTERED"],
            },
          },
        }),
      );
    }
  });

  it("PATCH는 수정 가능한 필드가 하나 이상 있어야 한다", () => {
    for (const [path, fields] of [
      ["/users/me", ["nickname", "avatar"]],
      ["/rooms/{roomId}", ["name", "description", "color"]],
    ] as const) {
      expect(document.paths[`/api/v1${path}`].patch?.requestBody).toMatchObject(
        jsonSchema({
          anyOf: fields.map((field) => ({ required: [field] })),
        }),
      );
    }
  });

  it("기존 앱은 FCM 토큰만 보내도 된다", () => {
    expect(
      document.paths["/api/v1/users/me/push-token"].put?.requestBody,
    ).toMatchObject(
      jsonSchema({
        required: ["token"],
        properties: { token: { type: "string", minLength: 1 } },
      }),
    );
  });

  it("프로필·핀·방 API에서 발생하는 검증과 권한 및 리소스 오류를 문서화한다", () => {
    const validation = { 400: ["VALIDATION_ERROR"] };
    const room = { ...validation, 404: ["ROOM_NOT_FOUND"] };
    const cases = [
      ["post", "/users", validation],
      ["patch", "/users/me", validation],
      ["put", "/users/me/push-token", validation],
      ["get", "/pins/{pinId}", validation],
      [
        "post",
        "/pins/{pinId}/accesses",
        { ...validation, 404: ["PIN_NOT_FOUND"] },
      ],
      [
        "post",
        "/pins/{pinId}/duplicate",
        { ...validation, 404: ["PIN_NOT_FOUND", "ROOM_NOT_FOUND"] },
      ],
      ["post", "/rooms", validation],
      ["get", "/rooms/{roomId}", validation],
      ["patch", "/rooms/{roomId}", room],
      ["post", "/rooms/{roomId}/invitations", validation],
      ["get", "/rooms/{roomId}/members", { ...room, 403: ["NOT_ROOM_MEMBER"] }],
      [
        "delete",
        "/rooms/{roomId}/members/me",
        { ...room, 403: ["NOT_ROOM_MEMBER", "PERSONAL_ROOM_NOT_ALLOWED"] },
      ],
      ["put", "/rooms/{roomId}/owner", { 404: ["ROOM_NOT_FOUND"] }],
    ] as const;
    for (const [method, path, errors] of cases) {
      const operation = document.paths[`/api/v1${path}`][method];
      for (const [status, codes] of Object.entries(errors)) {
        expect(
          operation?.responses[status],
          `${method} ${path} ${status}`,
        ).toMatchObject(
          jsonSchema({
            properties: {
              errorCode: { enum: expect.arrayContaining([...codes]) },
            },
          }),
        );
      }
    }
  });
});
