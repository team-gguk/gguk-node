import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { eq } from "drizzle-orm";
import { AppModule } from "../../../src/app.module";
import { DatabaseService } from "../../../src/infrastructures/db/database.service";
import { authSessions } from "../../../src/modules/account/auth-session.schema";
import { SessionService } from "../../../src/modules/account/session.service";
import { userIdentities } from "../../../src/modules/account/user-identity.schema";
import { authHeaders, withFakeTokenVerifier } from "../../auth";
import { startApp } from "../../start-app";

let app: INestApplication;
let baseUrl: string;
let db: DatabaseService["db"];

// 시나리오 파일끼리 DB를 공유하므로 인증 식별자를 매 실행 고유하게 만듭니다.
const authUid = `e2e-user-${randomUUID()}`;

function register(uid: string | null, body: Record<string, unknown>) {
  return fetch(`${baseUrl}/api/v1/users`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(uid ? authHeaders(uid) : {}),
    },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  ({ app, baseUrl } = await startApp(
    withFakeTokenVerifier(Test.createTestingModule({ imports: [AppModule] })),
  ));
  db = app.get(DatabaseService).db;
});

afterAll(async () => {
  await app.close();
});

describe("유저 등록", () => {
  it("폐기된 세션의 access 토큰으로는 프로필을 만들 수 없다", async () => {
    const sessions = app.get(SessionService);
    const uid = randomUUID();
    const pair = await sessions.issue(uid);
    await sessions.revoke(pair.refreshToken.split(".")[0]);
    const response = await fetch(`${baseUrl}/api/v1/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: `Bearer ${pair.accessToken}`,
      },
      body: JSON.stringify({ nickname: "꾹이", avatar: { color: "red" } }),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ errorCode: "UNAUTHORIZED" });
  });

  it("등록에 성공하면 프로필을 반환한다 (개인방은 응답에 미포함)", async () => {
    const response = await register(authUid, {
      nickname: "꾹이",
      avatar: { color: "red" },
    });

    expect(response.status).toBe(201);
    const { data } = (await response.json()) as {
      data: Record<string, unknown>;
    };
    expect(data.nickname).toBe("꾹이");
    expect(data.avatar).toEqual({ color: "red" });
    expect(data.identities).toEqual([]);
    expect(data.id).toBeString();
    expect(data).not.toContainKey("personalRoom");
  });

  it("같은 계정으로 재등록하면 409를 반환한다", async () => {
    const response = await register(authUid, {
      nickname: "다른이름",
      avatar: { color: "blue" },
    });

    expect(response.status).toBe(409);
    const body = (await response.json()) as { errorCode: string };
    expect(body.errorCode).toBe("USER_ALREADY_REGISTERED");
  });

  it("인증 정보가 없으면 401을 반환한다", async () => {
    const response = await register(null, {
      nickname: "꾹이",
      avatar: { color: "blue" },
    });

    expect(response.status).toBe(401);
    const body = (await response.json()) as { errorCode: string };
    expect(body.errorCode).toBe("UNAUTHORIZED");
  });

  it("닉네임 정책 위반은 400 VALIDATION_ERROR", async () => {
    const response = await register(`e2e-user-${randomUUID()}`, {
      nickname: "꾹!",
      avatar: { color: "blue" },
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { errorCode: string };
    expect(body.errorCode).toBe("VALIDATION_ERROR");
  });

  it("avatar 없이 등록하면 400 VALIDATION_ERROR (최초 진입 시 필수 입력)", async () => {
    const response = await register(`e2e-user-${randomUUID()}`, {
      nickname: "꾹이",
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { errorCode: string };
    expect(body.errorCode).toBe("VALIDATION_ERROR");
  });
});

describe("내 프로필", () => {
  it("등록·조회·수정 모두 내 로그인 수단의 provider와 linkedAt만 반환한다", async () => {
    const uid = randomUUID();
    const first = new Date("2026-01-01T00:00:00Z");
    const second = new Date("2026-01-02T00:00:00Z");
    await db.insert(userIdentities).values([
      {
        authUid: uid,
        provider: "apple",
        providerSub: randomUUID(),
        linkedAt: second,
        appleRefreshToken: "test-only",
        appleClientId: "test.app",
      },
      {
        authUid: uid,
        provider: "google",
        providerSub: randomUUID(),
        linkedAt: first,
      },
      { authUid: randomUUID(), provider: "kakao", providerSub: randomUUID() },
    ]);
    const registered = await register(uid, {
      nickname: "꾹이",
      avatar: { color: "red" },
    });
    const url = `${baseUrl}/api/v1/users/me`;
    const fetched = await fetch(url, { headers: authHeaders(uid) });
    const patched = await fetch(url, {
      method: "PATCH",
      headers: { ...authHeaders(uid), "Content-Type": "application/json" },
      body: JSON.stringify({ nickname: "수정" }),
    });
    expect([registered.status, fetched.status, patched.status]).toEqual([
      201, 200, 200,
    ]);
    for (const response of [registered, fetched, patched]) {
      const { data } = (await response.json()) as {
        data: Record<string, unknown>;
      };
      expect(Object.keys(data).sort()).toEqual([
        "avatar",
        "createdAt",
        "id",
        "identities",
        "nickname",
      ]);
      expect(data.identities).toEqual([
        { provider: "google", linkedAt: first.toISOString() },
        { provider: "apple", linkedAt: second.toISOString() },
      ]);
    }
  });

  it("Bearer 토큰으로 요청 유저를 식별한다", async () => {
    const response = await fetch(`${baseUrl}/api/v1/users/me`, {
      headers: authHeaders(authUid),
    });

    expect(response.status).toBe(200);
    const { data } = (await response.json()) as {
      data: { nickname: string; avatar: { color: string } };
    };
    expect(data.nickname).toBe("꾹이");
    expect(data.avatar).toEqual({ color: "red" });
  });

  it("인증 정보가 없으면 401", async () => {
    const response = await fetch(`${baseUrl}/api/v1/users/me`);

    expect(response.status).toBe(401);
    const body = (await response.json()) as { errorCode: string };
    expect(body.errorCode).toBe("UNAUTHORIZED");
  });

  it("토큰은 유효하나 등록 전이면 401 USER_NOT_REGISTERED", async () => {
    const response = await fetch(`${baseUrl}/api/v1/users/me`, {
      headers: authHeaders(`unknown-${randomUUID()}`),
    });

    expect(response.status).toBe(401);
    const body = (await response.json()) as { errorCode: string };
    expect(body.errorCode).toBe("USER_NOT_REGISTERED");
  });

  it("닉네임과 아바타를 수정한다", async () => {
    const response = await fetch(`${baseUrl}/api/v1/users/me`, {
      method: "PATCH",
      headers: {
        ...authHeaders(authUid),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        nickname: "새꾹이",
        avatar: { color: "purple" },
      }),
    });

    expect(response.status).toBe(200);
    const { data } = (await response.json()) as {
      data: { nickname: string; avatar: { color: string } };
    };
    expect(data.nickname).toBe("새꾹이");
    expect(data.avatar).toEqual({ color: "purple" });
  });

  it("빈 수정 요청은 400", async () => {
    const response = await fetch(`${baseUrl}/api/v1/users/me`, {
      method: "PATCH",
      headers: {
        ...authHeaders(authUid),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(400);
  });
});

describe("PUT /users/me/push-token", () => {
  async function registerUser() {
    const uid = `e2e-user-push-${randomUUID()}`;
    await register(uid, { nickname: "푸시", avatar: { color: "red" } });
    return uid;
  }

  function putToken(headers: Record<string, string>, token: string) {
    return fetch(`${baseUrl}/api/v1/users/me/push-token`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
  }

  async function tokensOf(uid: string) {
    const rows = await db
      .select({ token: authSessions.fcmToken })
      .from(authSessions)
      .where(eq(authSessions.authUid, uid));
    return rows.map((row) => row.token);
  }

  it("토큰을 바꾸면 새 토큰만 남는다", async () => {
    const uid = await registerUser();
    const token = randomUUID();

    await putToken(authHeaders(uid), randomUUID());
    const response = await putToken(authHeaders(uid), token);

    expect(response.status).toBe(200);
    expect(await tokensOf(uid)).toEqual([token]);
  });

  it("같은 토큰을 동시에 등록해도 모두 성공한다", async () => {
    const uid = await registerUser();
    const token = randomUUID();

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => putToken(authHeaders(uid), token)),
    );

    expect(responses.every((response) => response.ok)).toBe(true);
    expect(await tokensOf(uid)).toEqual([token]);
  });

  it("서로 다른 토큰을 동시에 등록해도 하나만 남는다", async () => {
    const uid = await registerUser();

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => putToken(authHeaders(uid), randomUUID())),
    );

    expect(responses.every((response) => response.ok)).toBe(true);
    expect(await tokensOf(uid)).toHaveLength(1);
  });

  it("재설치로 같은 토큰을 다른 유저가 등록하면 이전 유저의 토큰을 회수한다", async () => {
    const [before, after] = [await registerUser(), await registerUser()];
    const token = randomUUID();

    await putToken(authHeaders(before), token);
    await putToken(authHeaders(after), token);

    expect(await tokensOf(before)).toEqual([null]);
    expect(await tokensOf(after)).toEqual([token]);
  });

  it("인증 정보가 없으면 401을 반환한다", async () => {
    expect((await putToken({}, "token")).status).toBe(401);
  });
});
