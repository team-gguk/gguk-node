import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { eq } from "drizzle-orm";
import { decodeJwt } from "jose";
import { AppModule } from "../../../src/app.module";
import { DatabaseService } from "../../../src/infrastructures/db/database.service";
import { authSessions } from "../../../src/modules/account/auth-session.schema";
import { authHeaders, withFakeTokenVerifier } from "../../auth";
import { startApp } from "../../start-app";

type Tokens = { accessToken: string; refreshToken: string };

let app: INestApplication;
let baseUrl: string;

beforeAll(async () => {
  ({ app, baseUrl } = await startApp(
    withFakeTokenVerifier(Test.createTestingModule({ imports: [AppModule] })),
  ));
});

afterAll(async () => {
  await app.close();
});

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

function post(path: string, body = {}, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}/api/v1${path}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function startGuest(headers?: Record<string, string>): Promise<Tokens> {
  const response = await post("/auth/guest", {}, headers);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return ((await response.json()) as { data: Tokens }).data;
}

const register = (headers: Record<string, string>) =>
  post("/users", { nickname: "꾹이", avatar: { color: "red" } }, headers);

describe("POST /auth/guest", () => {
  it("Bearer가 없으면 부를 때마다 새 계정을 만든다", async () => {
    const [a, b] = [await startGuest(), await startGuest()];

    expect(decodeJwt(a.accessToken).sub).not.toBe(decodeJwt(b.accessToken).sub);
  });

  it("Firebase 토큰을 보내면 그 계정을 이어 쓴다", async () => {
    const uid = `e2e-auth-${randomUUID()}`;
    await register(authHeaders(uid));

    const { accessToken } = await startGuest(authHeaders(uid));

    const me = await fetch(`${baseUrl}/api/v1/users/me`, {
      headers: bearer(accessToken),
    });
    expect(me.status).toBe(200);
  });

  it("Firebase 토큰으로 시작하면 구버전 앱이 등록한 푸시 토큰을 넘겨받는다", async () => {
    const uid = `e2e-auth-${randomUUID()}`;
    const token = randomUUID();
    await register(authHeaders(uid));
    await fetch(`${baseUrl}/api/v1/users/me/push-token`, {
      method: "PUT",
      headers: { ...authHeaders(uid), "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });

    const { accessToken } = await startGuest(authHeaders(uid));

    const sid = decodeJwt(accessToken).sid as string;
    const [session] = await app
      .get(DatabaseService)
      .db.select({ fcmToken: authSessions.fcmToken })
      .from(authSessions)
      .where(eq(authSessions.id, sid));
    expect(session.fcmToken).toBe(token);
  });

  it("잘못된 토큰이나 꾹 토큰을 보내면 새 계정을 만들지 않고 401", async () => {
    const { accessToken } = await startGuest();

    for (const authorization of [
      "Bearer bad",
      "Basic x",
      `Bearer ${accessToken}`,
    ]) {
      const response = await post(
        "/auth/guest",
        {},
        { Authorization: authorization },
      );
      expect(response.status).toBe(401);
    }
  });
});

describe("POST /auth/refresh", () => {
  it("토큰 쌍을 돌려준다", async () => {
    const tokens = await startGuest();

    const response = await post("/auth/refresh", {
      refreshToken: tokens.refreshToken,
    });

    expect(response.status).toBe(200);
    // 발급한 지 60초가 안 됐으므로 같은 쌍이다.
    expect(await response.json()).toMatchObject({ data: tokens });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("유효하지 않은 토큰은 401 INVALID_REFRESH_TOKEN", async () => {
    const response = await post("/auth/refresh", { refreshToken: "bad" });

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      errorCode: "INVALID_REFRESH_TOKEN",
    });
  });
});

describe("POST /auth/logout", () => {
  it("로그아웃하면 그 refresh 토큰으로 갱신할 수 없다", async () => {
    const { accessToken, refreshToken } = await startGuest();

    const response = await post("/auth/logout", {}, bearer(accessToken));

    expect(response.status).toBe(200);
    expect((await post("/auth/refresh", { refreshToken })).status).toBe(401);
  });

  it("세션이 없는 Firebase 토큰은 401", async () => {
    const response = await post("/auth/logout", {}, authHeaders(randomUUID()));

    expect(response.status).toBe(401);
  });
});
