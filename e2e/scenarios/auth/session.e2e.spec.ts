import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  setSystemTime,
} from "bun:test";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { eq, type SQL } from "drizzle-orm";
import { AppModule } from "../../../src/app.module";
import { DatabaseService } from "../../../src/infrastructures/db/database.service";
import {
  authSessions,
  legacySessionId,
} from "../../../src/modules/account/auth-session.schema";
import { SessionService } from "../../../src/modules/account/session.service";
import { userIdentities } from "../../../src/modules/account/user-identity.schema";
import { UserRepository } from "../../../src/modules/user/user.repository";
import { users } from "../../../src/modules/user/user.schema";
import { authHeaders, withFakeTokenVerifier } from "../../auth";
import { startApp } from "../../start-app";

const INVALID = { errorCode: "INVALID_REFRESH_TOKEN" };

let app: INestApplication;
let baseUrl: string;
let db: DatabaseService["db"];
let service: SessionService;

beforeAll(async () => {
  ({ app, baseUrl } = await startApp(
    withFakeTokenVerifier(Test.createTestingModule({ imports: [AppModule] })),
  ));
  db = app.get(DatabaseService).db;
  service = app.get(SessionService);
});

afterEach(() => {
  setSystemTime();
});

afterAll(async () => {
  await app.close();
});

async function issue(authUid: string = randomUUID(), replaceSid?: string) {
  const pair = await service.issue(
    authUid,
    replaceSid ? { sid: replaceSid } : undefined,
  );
  return { authUid, pair, sid: pair.refreshToken.split(".")[0] };
}

function find(sid: string | SQL) {
  return db.select().from(authSessions).where(eq(authSessions.id, sid));
}

function advance(seconds: number) {
  setSystemTime(new Date(Date.now() + seconds * 1000));
}

async function tokenOf(sid: string | SQL) {
  return (await find(sid))[0]?.fcmToken;
}

const legacyTokenOf = (authUid: string) => tokenOf(legacySessionId(authUid));

function setToken(sid: string, token: string) {
  return db
    .update(authSessions)
    .set({ fcmToken: token })
    .where(eq(authSessions.id, sid));
}

function putToken(
  headers: Record<string, string>,
  token: string,
  extra: { appVersion?: string; platform?: "ios" | "android" } = {},
) {
  return fetch(`${baseUrl}/api/v1/users/me/push-token`, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ token, ...extra }),
  });
}

describe("세션 발급", () => {
  it("게스트는 10년, 로그인한 계정은 90일 유효하다", async () => {
    const member = randomUUID();
    await db
      .insert(userIdentities)
      .values({ authUid: member, provider: "kakao", providerSub: member });

    for (const [authUid, days] of [
      [randomUUID(), 3650],
      [member, 90],
    ] as const) {
      const { pair } = await issue(authUid);
      const remaining = pair.refreshExpiresAt.getTime() - Date.now();
      expect(Math.round(remaining / (24 * 60 * 60_000))).toBe(days);
    }
  });

  it("교체할 세션을 폐기하고, 계정이 바뀌어도 푸시 토큰을 옮긴다", async () => {
    const guest = await issue();
    const token = randomUUID();
    await setToken(guest.sid, token);

    const member = await issue(randomUUID(), guest.sid);

    expect(await find(guest.sid)).toEqual([]);
    expect(await tokenOf(member.sid)).toBe(token);
  });

  it("구버전 앱이 등록한 푸시 토큰은 동시에 발급해도 한 세션으로만 옮긴다", async () => {
    const authUid = randomUUID();
    const token = randomUUID();
    await db.insert(users).values({ authUid, nickname: "꾹이" });
    await putToken(authHeaders(authUid), token);

    const sessions = await Promise.all([1, 2, 3].map(() => issue(authUid)));

    const tokens = await Promise.all(sessions.map(({ sid }) => tokenOf(sid)));
    expect(tokens.filter((value) => value !== null)).toEqual([token]);
    expect(await legacyTokenOf(authUid)).toBeUndefined();
  });
});

describe("토큰 갱신", () => {
  it("60초 안에는 현재 토큰에 같은 쌍을 돌려준다", async () => {
    const { pair } = await issue();
    advance(50);

    expect(await service.refresh(pair.refreshToken)).toEqual(pair);
  });

  it("동시에 갱신해도 한 번만 교체하고 모두 같은 쌍을 받는다", async () => {
    const { pair, sid } = await issue();
    advance(61);

    const results = await Promise.all(
      Array.from({ length: 10 }, () => service.refresh(pair.refreshToken)),
    );

    expect(results[0].refreshToken).not.toBe(pair.refreshToken);
    for (const result of results) expect(result).toEqual(results[0]);
    expect((await find(sid))[0].generation).toBe(1);
  });

  it("직전 토큰은 60초 동안만 받고, 지나면 세션을 폐기한다", async () => {
    const { pair, sid } = await issue();
    advance(61);
    const next = await service.refresh(pair.refreshToken);

    advance(50);
    expect(await service.refresh(pair.refreshToken)).toEqual(next);

    advance(11);
    await expect(service.refresh(pair.refreshToken)).rejects.toMatchObject(
      INVALID,
    );
    expect(await find(sid)).toEqual([]);
  });

  it("두 세대 이상 지난 토큰은 60초 안이어도 세션을 폐기한다", async () => {
    const { pair, sid } = await issue();
    advance(61);
    const second = await service.refresh(pair.refreshToken);
    advance(61);
    await service.refresh(second.refreshToken);

    await expect(service.refresh(pair.refreshToken)).rejects.toMatchObject(
      INVALID,
    );
    expect(await find(sid)).toEqual([]);
  });

  it("위조하거나 만료된 토큰은 거절한다", async () => {
    const { pair, sid } = await issue();
    const [, , signature] = pair.refreshToken.split(".");
    for (const token of [
      "broken",
      "a.b.c",
      `${sid}.1.${signature}`,
      `${pair.refreshToken}.x`,
    ]) {
      await expect(service.refresh(token)).rejects.toMatchObject(INVALID);
    }

    await db
      .update(authSessions)
      .set({ expiresAt: new Date() })
      .where(eq(authSessions.id, sid));
    await expect(service.refresh(pair.refreshToken)).rejects.toMatchObject(
      INVALID,
    );
  });
});

describe("세션과 푸시 토큰", () => {
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  it("프로필 등록 전과 종료된 세션을 구분하고, 다른 기기는 계속 사용할 수 있다", async () => {
    const a = await issue();
    const b = await issue(a.authUid);
    const me = (token: string) =>
      fetch(`${baseUrl}/api/v1/users/me`, { headers: bearer(token) });
    const unregistered = await me(a.pair.accessToken);
    expect(unregistered.status).toBe(401);
    expect(await unregistered.json()).toMatchObject({
      errorCode: "USER_NOT_REGISTERED",
    });
    const [previous] = await db
      .insert(users)
      .values({ authUid: a.authUid, nickname: "이전" })
      .returning();
    expect((await me(a.pair.accessToken)).status).toBe(200);
    await service.revoke(a.sid);
    const ended = await me(a.pair.accessToken);
    expect(ended.status).toBe(401);
    expect(await ended.json()).toMatchObject({ errorCode: "UNAUTHORIZED" });
    expect((await me(b.pair.accessToken)).status).toBe(200);

    await service.revoke(b.sid);
    await db
      .update(users)
      .set({ deletedAt: new Date() })
      .where(eq(users.id, previous.id));
    await db.insert(users).values({ authUid: a.authUid, nickname: "재가입" });
    const next = await issue(a.authUid);
    expect((await me(a.pair.accessToken)).status).toBe(401);
    expect((await me(b.pair.accessToken)).status).toBe(401);
    expect((await me(next.pair.accessToken)).status).toBe(200);
  });

  it("구버전 푸시 등록 중 같은 UID로 재가입해도 이전 프로필의 세션을 다시 만들지 않는다", async () => {
    const authUid = randomUUID();
    const [old] = await db
      .insert(users)
      .values({
        authUid,
        nickname: "이전",
        deletedAt: new Date(),
      })
      .returning();
    await db.insert(users).values({ authUid, nickname: "현재" });
    await expect(
      app
        .get(UserRepository)
        .updatePushToken(
          { authUid, legacyUserId: old.id },
          { token: randomUUID() },
        ),
    ).rejects.toMatchObject({ errorCode: "UNAUTHORIZED" });
    expect(await find(legacySessionId(authUid))).toHaveLength(0);
  });

  it("기기마다 토큰을 하나씩 두고, 세션을 폐기하면 그 기기의 토큰만 지운다", async () => {
    const a = await issue();
    const b = await issue(a.authUid);
    await db.insert(users).values({ authUid: a.authUid, nickname: "꾹이" });
    const [oldA, newA, tokenB, legacy] = Array.from({ length: 4 }, () =>
      randomUUID(),
    );

    await putToken(bearer(a.pair.accessToken), oldA);
    await putToken(bearer(b.pair.accessToken), tokenB);
    await putToken(authHeaders(a.authUid), legacy);
    await putToken(bearer(a.pair.accessToken), newA);
    expect(await tokenOf(a.sid)).toBe(newA);
    expect(await tokenOf(b.sid)).toBe(tokenB);
    expect(await legacyTokenOf(a.authUid)).toBe(legacy);

    await service.revoke(a.sid);
    expect(await tokenOf(b.sid)).toBe(tokenB);
    const response = await putToken(bearer(a.pair.accessToken), newA);
    expect(response.status).toBe(401);
  });

  it("같은 토큰을 다시 등록하면 이전 자리에서 회수한다", async () => {
    const a = await issue();
    const b = await issue();
    for (const { authUid } of [a, b]) {
      await db.insert(users).values({ authUid, nickname: "꾹이" });
    }
    const token = randomUUID();

    await putToken(authHeaders(a.authUid), token);
    await putToken(bearer(a.pair.accessToken), token);
    expect(await legacyTokenOf(a.authUid)).toBeNull();

    await putToken(bearer(b.pair.accessToken), token);
    expect(await tokenOf(a.sid)).toBeNull();
    expect(await tokenOf(b.sid)).toBe(token);

    await putToken(authHeaders(a.authUid), token);
    expect(await tokenOf(b.sid)).toBeNull();
    expect(await legacyTokenOf(a.authUid)).toBe(token);
  });

  it("등록하는 사이 세션이 교체되면 401이고, 새 세션의 토큰은 남는다", async () => {
    const before = await issue();
    const token = randomUUID();
    await setToken(before.sid, token);
    const after = await issue(before.authUid, before.sid);

    await expect(
      app
        .get(UserRepository)
        .updatePushToken(
          { authUid: before.authUid, sid: before.sid },
          { token },
        ),
    ).rejects.toMatchObject({ errorCode: "UNAUTHORIZED" });
    expect(await tokenOf(after.sid)).toBe(token);
  });

  it("앱 버전과 플랫폼은 보낸 경우에만 저장하고, 생략하면 이전 값을 유지한다", async () => {
    const a = await issue();
    await db.insert(users).values({ authUid: a.authUid, nickname: "꾹이" });

    await putToken(bearer(a.pair.accessToken), randomUUID(), {
      appVersion: "1.2.3",
      platform: "ios",
    });
    expect(await find(a.sid)).toMatchObject([
      { appVersion: "1.2.3", platform: "ios" },
    ]);

    await putToken(bearer(a.pair.accessToken), randomUUID());
    expect(await find(a.sid)).toMatchObject([
      { appVersion: "1.2.3", platform: "ios" },
    ]);
  });

  it("구버전 앱 등록은 같은 토큰일 때만 앱 버전과 플랫폼을 유지한다", async () => {
    const authUid = randomUUID();
    await db.insert(users).values({ authUid, nickname: "꾹이" });
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    const legacyRow = async () => (await find(legacySessionId(authUid)))[0];

    await putToken(authHeaders(authUid), a, {
      appVersion: "1.2.3",
      platform: "ios",
    });
    await putToken(authHeaders(authUid), a);
    expect(await legacyRow()).toMatchObject({
      fcmToken: a,
      appVersion: "1.2.3",
      platform: "ios",
    });

    await putToken(authHeaders(authUid), b, { platform: "android" });
    expect(await legacyRow()).toMatchObject({
      fcmToken: b,
      appVersion: null,
      platform: "android",
    });

    await putToken(authHeaders(authUid), c);
    expect(await legacyRow()).toMatchObject({
      fcmToken: c,
      appVersion: null,
      platform: null,
    });
  });

  it("동시에 등록해도 모두 성공하고 하나만 남는다", async () => {
    const { authUid, pair, sid } = await issue();
    await db.insert(users).values({ authUid, nickname: "꾹이" });
    const same = randomUUID();
    const tokens: string[] = [same, same, same, randomUUID(), randomUUID()];

    const responses = await Promise.all(
      tokens.map((token) => putToken(bearer(pair.accessToken), token)),
    );

    expect(responses.every((response) => response.ok)).toBe(true);
    expect(tokens).toContain((await tokenOf(sid)) ?? "");
  });
});
