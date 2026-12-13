import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { eq } from "drizzle-orm";
import { AppModule } from "../../../src/app.module";
import { AppException } from "../../../src/common/exceptions/app.exception";
import { AccessTokenService } from "../../../src/infrastructures/auth/access-token.service";
import { DatabaseService } from "../../../src/infrastructures/db/database.service";
import type { VerifiedIdentity } from "../../../src/infrastructures/social/social.type";
import { SocialVerifier } from "../../../src/infrastructures/social/social-verifier";
import type { SocialCredential } from "../../../src/modules/account/account.dto";
import { authSessions } from "../../../src/modules/account/auth-session.schema";
import { SessionService } from "../../../src/modules/account/session.service";
import { userIdentities } from "../../../src/modules/account/user-identity.schema";
import { users } from "../../../src/modules/user/user.schema";
import { authHeaders, withFakeTokenVerifier } from "../../auth";
import { startApp } from "../../start-app";

let app: INestApplication;
let baseUrl: string;
let db: DatabaseService["db"];
let access: AccessTokenService;
let sessions: SessionService;
const subFor = (uid: string) =>
  db.select().from(userIdentities).where(eq(userIdentities.providerSub, uid));
const sessionsFor = (uid: string) =>
  db.select().from(authSessions).where(eq(authSessions.authUid, uid));
beforeAll(async () => {
  ({ app, baseUrl } = await startApp(
    withFakeTokenVerifier(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(SocialVerifier)
      .useValue({
        async verify(body: SocialCredential): Promise<VerifiedIdentity> {
          if (body.idToken === "unavailable")
            throw new AppException("PROVIDER_UNAVAILABLE", "제공자 장애", 502);
          if (body.idToken === "invalid")
            throw new AppException("INVALID_SOCIAL_TOKEN", "검증 실패", 401);
          if (body.provider === "apple")
            return {
              provider: "apple",
              sub: body.idToken,
              appleRefreshToken: `refresh-${body.authorizationCode}`,
              appleClientId: `client-${body.authorizationCode}`,
            };
          return { provider: body.provider, sub: body.idToken };
        },
      }),
  ));
  db = app.get(DatabaseService).db;
  access = app.get(AccessTokenService);
  sessions = app.get(SessionService);
});
afterAll(async () => {
  await app.close();
});

async function guest(uid: string = randomUUID(), expiresAt?: Date) {
  const pair = await sessions.issue(uid);
  const { sid } = await access.verify(pair.accessToken);
  if (!sid) throw new Error("세션 ID 누락");
  if (expiresAt)
    await db
      .update(authSessions)
      .set({ expiresAt })
      .where(eq(authSessions.id, sid));
  return { uid, sid, authorization: `Bearer ${pair.accessToken}` };
}
async function token(uid: string, sid: string) {
  return `Bearer ${(await access.sign({ uid, sid }, new Date())).token}`;
}
function login(sub: string, authorization?: string, appleCode?: string) {
  return fetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(authorization !== undefined && { authorization }),
    },
    body: JSON.stringify(
      appleCode
        ? { provider: "apple", idToken: sub, authorizationCode: appleCode }
        : { provider: "google", idToken: sub },
    ),
  });
}
async function signedIn(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  const { data } = (await response.json()) as {
    data: { accessToken: string; refreshExpiresAt: string };
  };
  expect(Object.keys(data).sort()).toEqual([
    "accessExpiresAt",
    "accessToken",
    "refreshExpiresAt",
    "refreshToken",
  ]);
  const { uid, sid } = await access.verify(data.accessToken);
  const [issued] = (await sessionsFor(uid)).filter((row) => row.id === sid);
  expect(issued.expiresAt.toISOString()).toBe(data.refreshExpiresAt);
  expect(issued.expiresAt.getTime() - issued.rotatedAt.getTime()).toBe(
    90 * 86400000,
  );
  return uid;
}

describe("POST /auth/login", () => {
  it("Bearer 없는 동시 첫 로그인과 재로그인이 동일한 계정을 쓰고 프로필은 생성하지 않는다", async () => {
    const sub = randomUUID();
    const ids = await Promise.all(
      [login(sub), login(sub)].map(async (result) => signedIn(await result)),
    );
    const rows = await subFor(sub);
    expect(rows).toHaveLength(1);
    expect(ids).toEqual([rows[0].authUid, rows[0].authUid]);
    expect(await signedIn(await login(sub))).toBe(rows[0].authUid);
    expect(
      await db.select().from(users).where(eq(users.authUid, rows[0].authUid)),
    ).toHaveLength(0);
  });

  it("게스트 토큰 없이 로그인하면 구버전과 다른 기기의 푸시 토큰은 그대로 두고 새 세션에만 등록한다", async () => {
    const sub = randomUUID();
    const first = await login(sub);
    const uid = await signedIn(first.clone());
    await db.insert(users).values({ authUid: uid, nickname: "회원" });
    const registerPush = async (
      headers: Record<string, string>,
      token: string,
    ) => {
      const response = await fetch(`${baseUrl}/api/v1/users/me/push-token`, {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      expect(response.status).toBe(200);
    };
    const bearer = async (response: Response) => {
      const { data } = (await response.json()) as {
        data: { accessToken: string };
      };
      return { Authorization: `Bearer ${data.accessToken}` };
    };
    const current = randomUUID();
    const legacy = randomUUID();
    await registerPush(await bearer(first), current);
    await registerPush(authHeaders(uid), legacy);
    const existing = await sessionsFor(uid);
    expect(existing.map((row) => row.fcmToken).sort()).toEqual(
      [current, legacy].sort(),
    );

    const second = await login(sub);
    expect(await signedIn(second.clone())).toBe(uid);
    const devices = await sessionsFor(uid);
    expect(devices).toHaveLength(3);
    for (const row of existing) expect(devices).toContainEqual(row);
    const added = devices.find((device) => device.fcmToken === null);
    expect(added).toBeDefined();

    const token = randomUUID();
    await registerPush(await bearer(second), token);
    const updated = await sessionsFor(uid);
    for (const row of existing) expect(updated).toContainEqual(row);
    expect(updated.find((device) => device.id === added?.id)?.fcmToken).toBe(
      token,
    );
  });

  it("제공자가 다르면 같은 sub라도 다른 계정으로 로그인한다", async () => {
    const sub = randomUUID();
    const google = await signedIn(await login(sub));
    const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "kakao", idToken: sub }),
    });
    const kakao = await signedIn(response);
    expect(kakao).toBeString();
    expect(kakao).not.toBe(google);
    expect((await subFor(sub)).map((row) => row.provider).sort()).toEqual([
      "google",
      "kakao",
    ]);
  });

  it("게스트 첫 로그인은 기존 계정과 프로필을 유지하고 현재 세션만 교체한다", async () => {
    const current = await guest();
    const other = await guest(current.uid);
    await db
      .update(authSessions)
      .set({ fcmToken: "current-device" })
      .where(eq(authSessions.id, current.sid));
    await db
      .update(authSessions)
      .set({ fcmToken: "other-device" })
      .where(eq(authSessions.id, other.sid));
    const [profile] = await db
      .insert(users)
      .values({ authUid: current.uid, nickname: "게스트" })
      .returning();
    const sub = randomUUID();
    expect(await signedIn(await login(sub, current.authorization))).toBe(
      current.uid,
    );
    expect((await subFor(sub))[0].authUid).toBe(current.uid);
    expect(
      (await db.select().from(users).where(eq(users.id, profile.id)))[0]
        .authUid,
    ).toBe(current.uid);
    const rows = await sessionsFor(current.uid);
    expect(rows).toHaveLength(2);
    expect(rows.find((s) => s.id === other.sid)?.fcmToken).toBe("other-device");
    expect(rows.find((s) => s.id !== other.sid)?.fcmToken).toBe(
      "current-device",
    );
    const ids = rows.map((s) => s.id);
    expect(ids).toContain(other.sid);
    expect(ids).not.toContain(current.sid);
  });

  it("이미 연결된 소셜 계정으로 전환해도 게스트 기록을 합치지 않는다", async () => {
    const current = await guest();
    const sub = randomUUID();
    const owner = await signedIn(await login(sub));
    const [profile] = await db
      .insert(users)
      .values({ authUid: current.uid, nickname: "게스트" })
      .returning();
    expect(await signedIn(await login(sub, current.authorization))).toBe(owner);
    expect(owner).not.toBe(current.uid);
    expect(
      (await db.select().from(users).where(eq(users.id, profile.id)))[0]
        .authUid,
    ).toBe(current.uid);
    expect(await sessionsFor(current.uid)).toHaveLength(0);
  });

  it("Apple 재로그인은 기존 연결일을 유지하고 두 폐기 자격정보를 함께 갱신한다", async () => {
    const sub = randomUUID();
    const uid = await signedIn(await login(sub, undefined, "first"));
    const [original] = await subFor(sub);
    expect(await signedIn(await login(sub, undefined, "second"))).toBe(uid);
    expect(await subFor(sub)).toEqual([
      {
        ...original,
        appleRefreshToken: "refresh-second",
        appleClientId: "client-second",
      },
    ]);
  });

  it("유효하지 않은 헤더, Firebase 토큰, 만료·폐기·다른 계정·회원 세션은 게스트로 쓸 수 없다", async () => {
    const expired = await guest(randomUUID(), new Date(0));
    const current = await guest();
    await db.insert(userIdentities).values({
      authUid: current.uid,
      provider: "kakao",
      providerSub: randomUUID(),
    });
    for (const authorization of [
      "",
      "Basic abc",
      "Bearer unknown",
      authHeaders(current.uid).Authorization,
      expired.authorization,
      await token(randomUUID(), randomUUID()),
      await token(randomUUID(), current.sid),
      current.authorization,
    ]) {
      const sub = randomUUID();
      const response = await login(sub, authorization);
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        errorCode: "UNAUTHORIZED",
      });
      expect(await subFor(sub)).toHaveLength(0);
    }
  });

  it("만료된 게스트 세션은 제공자 호출 전에 401을 돌려준다", async () => {
    const expired = await guest(randomUUID(), new Date(0));
    // 검증기를 호출했다면 이 입력은 502를 반환한다.
    const response = await login(
      "unavailable",
      expired.authorization,
      "one-time",
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ errorCode: "UNAUTHORIZED" });
  });

  it("같은 게스트의 두 기기가 동시에 서로 다른 첫 연결을 해도 하나만 승격한다", async () => {
    const first = await guest();
    const second = await guest(first.uid);
    const results = await Promise.all([
      login(randomUUID(), first.authorization),
      login(randomUUID(), second.authorization),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  it("소셜 검증 실패와 제공자 장애는 원래 오류를 유지한다", async () => {
    for (const [sub, status, code] of [
      ["invalid", 401, "INVALID_SOCIAL_TOKEN"],
      ["unavailable", 502, "PROVIDER_UNAVAILABLE"],
    ] as const) {
      const response = await login(sub);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ errorCode: code });
      expect(await subFor(sub)).toHaveLength(0);
    }
  });

  it("세션 발급이 실패하면 소셜 연결과 세션 교체를 모두 되돌린다", async () => {
    const current = await guest();
    const sub = randomUUID();
    const signing = spyOn(access, "sign").mockRejectedValueOnce(
      new Error("테스트 서명 실패"),
    );
    try {
      expect((await login(sub, current.authorization)).status).toBe(500);
    } finally {
      signing.mockRestore();
    }
    expect(await subFor(sub)).toHaveLength(0);
    expect((await sessionsFor(current.uid)).map((s) => s.id)).toEqual([
      current.sid,
    ]);
  });
});
