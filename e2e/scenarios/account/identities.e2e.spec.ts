import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { eq } from "drizzle-orm";
import { AppModule } from "../../../src/app.module";
import { AppException } from "../../../src/common/exceptions/app.exception";
import { DatabaseService } from "../../../src/infrastructures/db/database.service";
import type { VerifiedIdentity } from "../../../src/infrastructures/social/social.type";
import { SocialVerifier } from "../../../src/infrastructures/social/social-verifier";
import type {
  IdentityProvider,
  SocialCredential,
} from "../../../src/modules/account/account.dto";
import { authSessions } from "../../../src/modules/account/auth-session.schema";
import { SessionService } from "../../../src/modules/account/session.service";
import { userIdentities } from "../../../src/modules/account/user-identity.schema";
import { users } from "../../../src/modules/user/user.schema";
import { authHeaders, withFakeTokenVerifier } from "../../auth";
import { startApp } from "../../start-app";

let app: INestApplication;
let baseUrl: string;
let db: DatabaseService["db"];
let sessions: SessionService;
const revokeApple = mock(async (_token: string, _clientId: string) => {});
const unavailable = () =>
  new AppException("PROVIDER_UNAVAILABLE", "테스트 제공자 장애", 502);
const verify = mock(
  async (body: SocialCredential): Promise<VerifiedIdentity> => {
    if (body.idToken === "invalid")
      throw new AppException("INVALID_SOCIAL_TOKEN", "검증 실패", 401);
    if (body.idToken === "unavailable") throw unavailable();
    return body.provider === "apple"
      ? {
          provider: "apple",
          sub: body.idToken,
          appleRefreshToken: "test-refresh",
          appleClientId: "test.app",
        }
      : { provider: body.provider, sub: body.idToken };
  },
);

beforeAll(async () => {
  ({ app, baseUrl } = await startApp(
    withFakeTokenVerifier(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(SocialVerifier)
      .useValue({ verify, revokeApple }),
  ));
  db = app.get(DatabaseService).db;
  sessions = app.get(SessionService);
});
afterAll(async () => {
  await app.close();
});

async function account(
  provider: IdentityProvider | "guest" = "google",
  registered = true,
) {
  const uid = randomUUID();
  if (registered)
    await db.insert(users).values({ authUid: uid, nickname: "테스트" });
  if (provider !== "guest") {
    await db.insert(userIdentities).values({
      authUid: uid,
      provider,
      providerSub: randomUUID(),
      ...(provider === "apple" && {
        appleRefreshToken: "test-refresh",
        appleClientId: "test.app",
      }),
    });
  }
  const pair = await sessions.issue(uid);
  return {
    uid,
    bearer: `Bearer ${pair.accessToken}`,
    sid: pair.refreshToken.split(".")[0],
  };
}
function request(
  method: "POST" | "DELETE",
  bearer?: string,
  path = "",
  body?: unknown,
) {
  return fetch(`${baseUrl}/api/v1/users/me/identities${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(bearer && { authorization: bearer }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
function link(
  bearer: string,
  provider: IdentityProvider,
  sub: string = randomUUID(),
) {
  return request("POST", bearer, "", {
    provider,
    idToken: sub,
    ...(provider === "apple" && { authorizationCode: "test-code" }),
  });
}
function unlink(bearer: string, provider: IdentityProvider) {
  return request("DELETE", bearer, `/${provider}`);
}
async function errorIs(response: Response, status: number, errorCode: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ errorCode });
}
const rowsFor = (uid: string) =>
  db.select().from(userIdentities).where(eq(userIdentities.authUid, uid));

describe("프로필의 소셜 로그인 수단", () => {
  it("등록된 회원도 Firebase 토큰으로는 로그인 수단을 변경할 수 없다", async () => {
    const a = await account();
    await link(a.bearer, "kakao");
    const firebase = authHeaders(a.uid).Authorization;
    verify.mockClear();
    await errorIs(await link(firebase, "apple"), 403, "GGUK_SESSION_REQUIRED");
    await errorIs(
      await unlink(firebase, "google"),
      403,
      "GGUK_SESSION_REQUIRED",
    );
    expect(verify).not.toHaveBeenCalled();
    expect((await rowsFor(a.uid)).map((r) => r.provider).sort()).toEqual([
      "google",
      "kakao",
    ]);
  });

  it("게스트는 /auth/login에서 회원 세션으로 교체한 뒤에만 추가 연결할 수 있다", async () => {
    const guest = await account("guest");
    verify.mockClear();
    await errorIs(
      await link(guest.bearer, "apple"),
      403,
      "SOCIAL_LOGIN_REQUIRED",
    );
    expect(verify).not.toHaveBeenCalled();
    await errorIs(
      await unlink(guest.bearer, "google"),
      404,
      "IDENTITY_NOT_FOUND",
    );
    expect(await rowsFor(guest.uid)).toHaveLength(0);

    const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: guest.bearer,
      },
      body: JSON.stringify({ provider: "google", idToken: randomUUID() }),
    });
    expect(response.status).toBe(200);
    const { data } = (await response.json()) as {
      data: { accessToken: string; refreshExpiresAt: string };
    };
    const rows = await db
      .select()
      .from(authSessions)
      .where(eq(authSessions.authUid, guest.uid));
    expect(rows).toHaveLength(1);
    expect(rows[0].id).not.toBe(guest.sid);
    expect(rows[0].expiresAt.toISOString()).toBe(data.refreshExpiresAt);
    expect(rows[0].expiresAt.getTime() - rows[0].rotatedAt.getTime()).toBe(
      90 * 86400000,
    );
    await errorIs(await link(guest.bearer, "apple"), 401, "UNAUTHORIZED");
    expect((await link(`Bearer ${data.accessToken}`, "apple")).status).toBe(
      201,
    );
    expect(await rowsFor(guest.uid)).toHaveLength(2);
  });

  it("소셜 토큰 검증 중에 세션이 폐기되면 로그인 수단을 추가하지 않는다", async () => {
    const member = await account();
    verify.mockImplementationOnce(async ({ idToken }) => {
      await sessions.revoke(member.sid);
      return { provider: "kakao", sub: idToken };
    });
    await errorIs(await link(member.bearer, "kakao"), 401, "UNAUTHORIZED");
    expect((await rowsFor(member.uid)).map((row) => row.provider)).toEqual([
      "google",
    ]);
  });

  it("추가 연결을 원래 세션으로 조회하고 제공자와 연결 시각만 반환한다", async () => {
    const a = await account();
    const [first] = await rowsFor(a.uid);
    const expected = [
      { provider: first.provider, linkedAt: first.linkedAt.toISOString() },
    ];
    for (const provider of ["apple", "kakao"] as const) {
      const res = await link(a.bearer, provider);
      expect(res.status).toBe(201);
      const { data } = (await res.json()) as {
        data: { provider: IdentityProvider; linkedAt: string };
      };
      expect(data).toEqual({ provider, linkedAt: expect.any(String) });
      expect(new Date(data.linkedAt).toISOString()).toBe(data.linkedAt);
      expected.push(data);
    }
    const profile = await fetch(`${baseUrl}/api/v1/users/me`, {
      headers: { authorization: a.bearer },
    });
    expect(profile.status).toBe(200);
    expect(await profile.json()).toMatchObject({
      data: { identities: expected },
    });
    expect(
      (await rowsFor(a.uid)).find((r) => r.provider === "apple"),
    ).toMatchObject({
      appleRefreshToken: "test-refresh",
      appleClientId: "test.app",
    });
  });

  it("같은 제공자 중복과 다른 계정이 소유한 신원을 구분한다", async () => {
    const a = await account("kakao"),
      b = await account("kakao"),
      sub = randomUUID();
    expect((await link(a.bearer, "google", sub)).status).toBe(201);
    await errorIs(
      await link(a.bearer, "google", sub),
      409,
      "PROVIDER_ALREADY_LINKED",
    );
    await errorIs(
      await link(a.bearer, "google"),
      409,
      "PROVIDER_ALREADY_LINKED",
    );
    await errorIs(
      await link(b.bearer, "google", sub),
      409,
      "IDENTITY_ALREADY_LINKED",
    );
    expect((await rowsFor(b.uid)).map((r) => r.provider)).toEqual(["kakao"]);
  });

  it("두 계정이 같은 신원을 동시에 연결하면 한쪽만 소유한다", async () => {
    const a = await account(),
      b = await account(),
      sub = randomUUID();
    const results = await Promise.all(
      [a, b].map((x) => link(x.bearer, "kakao", sub)),
    );
    expect(results.map((x) => x.status).sort()).toEqual([201, 409]);
    const conflict = results.find((x) => x.status === 409);
    if (!conflict) throw new Error("중복 연결을 허용했습니다.");
    await errorIs(conflict, 409, "IDENTITY_ALREADY_LINKED");
  });

  it("마지막 수단과 미연결 제공자 해제를 구분하고, 둘을 동시에 해제해도 하나는 남는다", async () => {
    const a = await account();
    await errorIs(await unlink(a.bearer, "kakao"), 404, "IDENTITY_NOT_FOUND");
    await errorIs(await unlink(a.bearer, "google"), 409, "LAST_IDENTITY");
    await link(a.bearer, "kakao");
    const results = await Promise.all([
      unlink(a.bearer, "google"),
      unlink(a.bearer, "kakao"),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    for (const response of results) {
      if (response.status === 409)
        await errorIs(response, 409, "LAST_IDENTITY");
      else expect(await response.json()).toEqual({ data: { ok: true } });
    }
    expect(await rowsFor(a.uid)).toHaveLength(1);
  });

  it("Apple 폐기 실패는 연결을 보존하고 재시도가 성공하면 삭제한다", async () => {
    const a = await account("apple");
    revokeApple.mockClear();
    await errorIs(await unlink(a.bearer, "apple"), 409, "LAST_IDENTITY");
    expect(revokeApple).not.toHaveBeenCalled();
    await link(a.bearer, "google");
    revokeApple.mockRejectedValueOnce(unavailable());
    await errorIs(await unlink(a.bearer, "apple"), 502, "PROVIDER_UNAVAILABLE");
    expect(await rowsFor(a.uid)).toHaveLength(2);
    const success = await unlink(a.bearer, "apple");
    expect(success.status).toBe(200);
    expect(await success.json()).toEqual({ data: { ok: true } });
    expect(revokeApple.mock.calls).toEqual([
      ["test-refresh", "test.app"],
      ["test-refresh", "test.app"],
    ]);
    expect((await rowsFor(a.uid)).map((r) => r.provider)).toEqual(["google"]);
  });

  it("폐기 정보가 누락된 Apple 연결도 삭제하지 않는다", async () => {
    const a = await account();
    await db
      .insert(userIdentities)
      .values({ authUid: a.uid, provider: "apple", providerSub: randomUUID() });
    revokeApple.mockClear();
    await errorIs(await unlink(a.bearer, "apple"), 502, "PROVIDER_UNAVAILABLE");
    expect(revokeApple).not.toHaveBeenCalled();
    expect(await rowsFor(a.uid)).toHaveLength(2);
  });

  it("잘못된 입력·소셜 검증 실패·제공자 장애를 구분한다", async () => {
    const a = await account("apple");
    await errorIs(
      await request("POST", a.bearer, "", {
        provider: "apple",
        idToken: "example",
      }),
      400,
      "VALIDATION_ERROR",
    );
    await errorIs(
      await request("DELETE", a.bearer, "/other"),
      400,
      "VALIDATION_ERROR",
    );
    await errorIs(
      await link(a.bearer, "kakao", "invalid"),
      401,
      "INVALID_SOCIAL_TOKEN",
    );
    await errorIs(
      await link(a.bearer, "google", "unavailable"),
      502,
      "PROVIDER_UNAVAILABLE",
    );
    expect((await rowsFor(a.uid)).map((r) => r.provider)).toEqual(["apple"]);
  });

  it("미등록 계정과 만료·폐기된 세션은 로그인 수단을 변경할 수 없다", async () => {
    const a = await account("google", false),
      b = await account(),
      expired = await account();
    await errorIs(
      await request("DELETE", undefined, "/apple"),
      401,
      "UNAUTHORIZED",
    );
    await errorIs(await link(a.bearer, "google"), 401, "USER_NOT_REGISTERED");
    await db
      .update(authSessions)
      .set({ expiresAt: new Date(0) })
      .where(eq(authSessions.id, expired.sid));
    await errorIs(await link(expired.bearer, "apple"), 401, "UNAUTHORIZED");
    await errorIs(await unlink(expired.bearer, "google"), 401, "UNAUTHORIZED");
    await sessions.revoke(b.sid);
    await errorIs(
      await link(b.bearer, "apple", "unavailable"),
      401,
      "UNAUTHORIZED",
    );
    await errorIs(await link(b.bearer, "apple"), 401, "UNAUTHORIZED");
    await errorIs(await unlink(b.bearer, "google"), 401, "UNAUTHORIZED");
    expect((await rowsFor(b.uid)).map((r) => r.provider)).toEqual(["google"]);
  });
});
