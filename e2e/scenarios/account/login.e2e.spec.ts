import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { and, eq, inArray, isNull } from "drizzle-orm";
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
import { InvitationRepository } from "../../../src/modules/invitation/invitation.repository";
import { invitations } from "../../../src/modules/invitation/invitation.schema";
import { generateInvitationCode } from "../../../src/modules/invitation/invitation.util";
import { NotificationRepository } from "../../../src/modules/notification/notification.repository";
import { notifications } from "../../../src/modules/notification/notification.schema";
import { pins } from "../../../src/modules/pin/pin.schema";
import { pinAccesses } from "../../../src/modules/pin/pin-access.schema";
import { pinComments } from "../../../src/modules/pin/pin-comment.schema";
import { places } from "../../../src/modules/place/place.schema";
import type { PlaceMatch } from "../../../src/modules/place/place.type";
import { PlaceResultRepository } from "../../../src/modules/place/place-result.repository";
import { rooms } from "../../../src/modules/room/room.schema";
import type { RoomSummaryResponse } from "../../../src/modules/room/room.type";
import { roomMembers } from "../../../src/modules/room/room-member.schema";
import { sources } from "../../../src/modules/source/source.schema";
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

  it("기존 소셜 계정에 프로필이 없으면 게스트 프로필과 개인방을 그대로 넘긴다", async () => {
    const current = await guest();
    await guest(current.uid);
    const sub = randomUUID();
    const owner = await signedIn(await login(sub));
    const [original] = await sessionsFor(owner);
    const profile = await seedProfile(current.uid, "게스트");
    const pushRegistration = await fetch(
      `${baseUrl}/api/v1/users/me/push-token`,
      {
        method: "PUT",
        headers: {
          Authorization: current.authorization,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          token: "guest-device",
          appVersion: "1.2.3",
          platform: "ios",
        }),
      },
    );
    expect(pushRegistration.status).toBe(200);
    expect(await signedIn(await login(sub, current.authorization))).toBe(owner);
    expect(await activeProfiles(owner)).toMatchObject([
      { id: profile.id, nickname: "게스트" },
    ]);
    expect(await activeProfiles(current.uid)).toHaveLength(0);
    expect(await activeRoom(profile.roomId)).toMatchObject({
      ownerId: profile.id,
    });
    expect(await sessionsFor(current.uid)).toHaveLength(0);
    const rows = await sessionsFor(owner);
    expect(rows).toHaveLength(2);
    expect(rows.find((s) => s.id === original.id)).toEqual(original);
    expect(rows.find((s) => s.id !== original.id)).toMatchObject({
      fcmToken: "guest-device",
      appVersion: "1.2.3",
      platform: "ios",
    });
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

const activeProfiles = (uid: string) =>
  db
    .select()
    .from(users)
    .where(and(eq(users.authUid, uid), isNull(users.deletedAt)));

async function activeRoom(id: string) {
  const [room] = await db
    .select()
    .from(rooms)
    .where(and(eq(rooms.id, id), isNull(rooms.deletedAt)));
  return room;
}

async function seedRoom(
  ownerId: string,
  type: "personal" | "shared",
  members: string[] = [],
) {
  const [room] = await db
    .insert(rooms)
    .values({ ownerId, type, name: "테스트방", color: "gray" })
    .returning();
  await db
    .insert(roomMembers)
    .values(
      [ownerId, ...members].map((userId) => ({ roomId: room.id, userId })),
    );
  return room.id;
}

async function seedProfile(authUid: string, nickname: string) {
  const [profile] = await db
    .insert(users)
    .values({ authUid, nickname })
    .returning();
  return { id: profile.id, roomId: await seedRoom(profile.id, "personal") };
}

async function seedPlace() {
  const [place] = await db
    .insert(places)
    .values({
      provider: "kakao",
      providerPlaceId: randomUUID(),
      name: "카페",
      address: "서울",
      lat: 37.5,
      lng: 127,
    })
    .returning();
  return place.id;
}

describe("게스트의 공동방 이용", () => {
  const request = (
    authorization: string,
    method: string,
    path: string,
    body?: object,
  ) =>
    fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers: { authorization, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  async function blocked(
    authorization: string,
    method: string,
    path: string,
    body?: object,
  ) {
    const res = await request(authorization, method, path, body);
    expect(res.status, `${method} ${path}`).toBe(403);
    expect(await res.json()).toMatchObject({
      errorCode: "SOCIAL_LOGIN_REQUIRED",
    });
  }

  async function accessToken(response: Response) {
    expect(response.status).toBe(200);
    const { data } = (await response.json()) as {
      data: { accessToken: string };
    };
    return `Bearer ${data.accessToken}`;
  }

  it("같은 초대로 게스트는 가입할 수 없고 소셜 로그인 후에는 생성과 가입이 가능하다", async () => {
    const { uid, authorization } = await guest();
    const profile = await seedProfile(uid, "게스트");
    const owner = await seedProfile(randomUUID(), "방장");
    const roomId = await seedRoom(owner.id, "shared");
    const { code } = await app
      .get(InvitationRepository)
      .createInvitation(roomId, owner.id);
    const join = `/rooms/${roomId}/members`;
    const body = { inviteCode: code };

    await blocked(authorization, "POST", "/rooms", { name: "새방" });
    await blocked(authorization, "POST", join, body);
    expect(
      await db.$count(roomMembers, eq(roomMembers.userId, profile.id)),
    ).toBe(1);
    expect((await fetch(`${baseUrl}/api/v1/invitations/${code}`)).status).toBe(
      200,
    );

    const member = await accessToken(await login(randomUUID(), authorization));
    expect((await request(member, "POST", join, body)).status).toBe(200);
    expect(
      (await request(member, "POST", "/rooms", { name: "새방" })).status,
    ).toBe(201);
  });

  it("기존 회원으로 이관해도 공동방 멤버십은 유지되고 이전 게스트 세션은 만료된다", async () => {
    const { current, sub, from, to } = await migrationPair();
    const host = await seedProfile(randomUUID(), "방장");
    const shared = await seedRoom(host.id, "shared", [from.id]);
    const room = `/rooms/${shared}`;
    await blocked(current.authorization, "GET", room);

    const member = await accessToken(await login(sub, current.authorization));
    expect((await request(current.authorization, "GET", room)).status).toBe(
      401,
    );
    expect((await request(member, "GET", room)).status).toBe(200);
    const members = await request(member, "GET", `${room}/members`);
    const { data } = (await members.json()) as { data: { userId: string }[] };
    expect(data.map(({ userId }) => userId).sort()).toEqual(
      [host.id, to.id].sort(),
    );
    for (const row of data) expect(row).not.toHaveProperty("roomType");
  });

  it("게스트 목록에는 참여 중인 공동방의 썸네일과 멤버가 보이고 장소 매칭은 개인방에만 포함된다", async () => {
    const { uid, authorization } = await guest();
    const me = await seedProfile(uid, "기존유저");
    const host = await seedProfile(randomUUID(), "방장");
    const shared = await seedRoom(host.id, "shared", [me.id]);
    const left = await seedRoom(host.id, "shared", [me.id]);
    await db
      .update(roomMembers)
      .set({ deletedAt: new Date() })
      .where(and(eq(roomMembers.roomId, left), eq(roomMembers.userId, me.id)));

    const placeId = await seedPlace();
    const thumbnail = "https://example.com/room.jpg";
    const [own] = await db
      .insert(pins)
      .values([
        { roomId: me.roomId, placeId, createdBy: me.id },
        { roomId: shared, placeId, createdBy: host.id, images: [thumbnail] },
      ])
      .returning();

    const list = async (query: string) => {
      const response = await request(authorization, "GET", `/rooms${query}`);
      expect(response.status).toBe(200);
      const { data } = (await response.json()) as {
        data: RoomSummaryResponse[];
      };
      expect(data.map((room) => room.id).sort()).toEqual(
        [me.roomId, shared].sort(),
      );
      return data;
    };

    const basic = (await list("")).find((room) => room.id === shared);
    expect(basic).toMatchObject({
      type: "shared",
      memberCount: 2,
      pinCount: 1,
      thumbnailList: [thumbnail],
    });
    expect(basic).not.toHaveProperty("users");

    const rooms = await list(`?showUsers=true&showHasPlaceId=${placeId}`);
    const group = rooms.find((room) => room.id === shared);
    expect(group?.users?.map((user) => user.userId).sort()).toEqual(
      [host.id, me.id].sort(),
    );
    expect(group).not.toHaveProperty("hasPlace");
    expect(group).not.toHaveProperty("matchedPinId");
    expect(rooms.find((room) => room.id === me.roomId)).toMatchObject({
      hasPlace: true,
      matchedPinId: own.id,
    });
  });

  it("Firebase 교환 후에도 공동방 목록을 유지하고 로그인하면 공동방 카드와 핀을 다시 볼 수 있다", async () => {
    const uid = randomUUID();
    const { id, roomId: personal } = await seedProfile(uid, "기존유저");
    const legacy = authHeaders(uid).Authorization;
    const created = await request(legacy, "POST", "/rooms", { name: "기존방" });
    expect(created.status).toBe(201);
    const {
      data: { id: shared },
    } = (await created.json()) as { data: { id: string } };
    const placeId = await seedPlace();
    const [own, other] = await db
      .insert(pins)
      .values([
        { roomId: personal, placeId: await seedPlace(), createdBy: id },
        { roomId: shared, placeId, createdBy: id },
      ])
      .returning();
    expect((await request(legacy, "GET", `/rooms/${shared}`)).status).toBe(200);

    const token = await accessToken(
      await request(legacy, "POST", "/auth/guest"),
    );
    const get = (path: string) => request(token, "GET", path);
    const listPath = `/rooms?showUsers=true&showHasPlaceId=${placeId}`;
    const list = await get(listPath);
    expect(await list.json()).toMatchObject({
      data: expect.arrayContaining([
        expect.objectContaining({
          id: personal,
          hasPlace: false,
          matchedPinId: null,
        }),
        expect.objectContaining({ id: shared, name: "기존방", ownerId: id }),
      ]),
    });
    expect(await (await get("/pins")).json()).toMatchObject({
      data: [{ id: own.id }],
    });
    expect(await (await get("/pins?pageSize=1")).json()).toMatchObject({
      data: [{ id: own.id }],
      pagination: { hasNext: false },
    });
    for (const path of [
      `/rooms/${personal}`,
      `/rooms/${personal}/cards`,
      `/pins?roomId=${personal}`,
      `/pins/${own.id}`,
      `/pins/${own.id}/comments`,
    ]) {
      expect((await get(path)).status, path).toBe(200);
    }
    expect(
      (
        await request(token, "POST", `/pins/${own.id}/comments`, {
          content: "개인방 메모",
        })
      ).status,
    ).toBe(201);
    const room = `/rooms/${shared}`;
    const pin = `/pins/${other.id}`;
    for (const path of [
      room,
      `${room}/members`,
      `${room}/cards`,
      `/pins?roomId=${shared}`,
      pin,
      `${pin}/comments`,
    ]) {
      await blocked(token, "GET", path);
    }
    await blocked(token, "PATCH", room, { name: "수정" });
    await blocked(token, "PUT", `${room}/owner`, { nextOwnerId: randomUUID() });
    await blocked(token, "POST", `${room}/invitations`);
    await blocked(token, "DELETE", `${room}/members/me`);
    await blocked(token, "POST", `${pin}/comments`, { content: "코멘트" });
    await blocked(token, "DELETE", `${pin}/comments/${randomUUID()}`);
    await blocked(token, "POST", `${pin}/accesses`);
    await blocked(token, "DELETE", pin);
    await blocked(token, "POST", `${pin}/duplicate`, { roomIds: [personal] });
    await blocked(token, "POST", `/pins/${own.id}/duplicate`, {
      roomIds: [shared],
    });
    await blocked(token, "POST", "/rooms/pins", {
      roomIds: [personal, shared],
      url: "https://www.instagram.com/p/Abc123/",
    });
    expect(await db.$count(pins, eq(pins.createdBy, id))).toBe(2);

    const member = await accessToken(await login(randomUUID(), token));
    expect(await (await request(member, "GET", room)).json()).toMatchObject({
      data: { ownerId: id, name: "기존방" },
    });
    expect((await request(member, "GET", pin)).status).toBe(200);
    expect((await request(member, "GET", `${room}/cards`)).status).toBe(200);
    expect(await (await request(member, "GET", listPath)).json()).toMatchObject(
      {
        data: expect.arrayContaining([
          expect.objectContaining({
            id: shared,
            hasPlace: true,
            matchedPinId: other.id,
          }),
        ]),
      },
    );
  });
});

async function migrationPair() {
  const current = await guest();
  const sub = randomUUID();
  const owner = await signedIn(await login(sub));
  const from = await seedProfile(current.uid, "게스트");
  const to = await seedProfile(owner, "기존회원");
  return { current, sub, owner, from, to };
}

describe("POST /auth/login — 기존 회원으로 게스트 데이터 이관", () => {
  it("두 게스트가 같은 소셜 계정에 동시에 처음 로그인해도 양쪽 기록을 한 번씩 합친다", async () => {
    const sub = randomUUID();
    const guests = [await guest(), await guest()];
    const profiles = await Promise.all(
      guests.map((g) => seedProfile(g.uid, "게스트")),
    );
    for (const profile of profiles) {
      await db.insert(pins).values({
        roomId: profile.roomId,
        createdBy: profile.id,
        placeId: await seedPlace(),
      });
    }
    const [first, second] = await Promise.all(
      guests.map((g) => login(sub, g.authorization).then(signedIn)),
    );
    expect(first).toBe(second);
    expect(await subFor(sub)).toHaveLength(1);
    expect(await sessionsFor(first)).toHaveLength(2);
    const winner = guests.findIndex((g) => g.uid === first);
    expect(winner).toBeGreaterThanOrEqual(0);
    const other = 1 - winner;
    expect(await sessionsFor(guests[other].uid)).toHaveLength(0);
    expect(await activeRoom(profiles[other].roomId)).toBeUndefined();
    const saved = await db
      .select()
      .from(pins)
      .where(
        and(eq(pins.roomId, profiles[winner].roomId), isNull(pins.deletedAt)),
      );
    expect(saved).toHaveLength(2);
    expect(saved.every((pin) => pin.createdBy === profiles[winner].id)).toBe(
      true,
    );
  });

  it("프로필이 없는 게스트는 기존 회원의 프로필을 유지하고 게스트 세션만 정리한다", async () => {
    const current = await guest();
    await guest(current.uid);
    const sub = randomUUID();
    const owner = await signedIn(await login(sub));
    const member = await seedProfile(owner, "기존회원");
    expect(await signedIn(await login(sub, current.authorization))).toBe(owner);
    expect(await sessionsFor(current.uid)).toHaveLength(0);
    expect(await sessionsFor(owner)).toHaveLength(2);
    expect((await activeRoom(member.roomId))?.ownerId).toBe(member.id);
  });

  it("개인방의 중복 장소는 회원 핀에 합치고 코멘트·조회 기록과 알림 대상을 유지한다", async () => {
    const { current, sub, owner, from, to } = await migrationPair();
    const placeId = await seedPlace();
    const [original, duplicate, unique] = await db
      .insert(pins)
      .values([
        { roomId: to.roomId, createdBy: to.id, placeId, images: ["a", "b"] },
        {
          roomId: from.roomId,
          createdBy: from.id,
          placeId,
          images: ["b", "c"],
        },
        { roomId: from.roomId, createdBy: from.id, placeId: await seedPlace() },
      ])
      .returning();
    await db.insert(pinComments).values([
      { pinId: original.id, createdBy: to.id, content: "회원 기록" },
      {
        pinId: duplicate.id,
        createdBy: from.id,
        content: "게스트 기록",
        authorNickname: "예전닉네임",
        authorAvatar: { color: "pink" },
      },
    ]);
    await db
      .insert(pinAccesses)
      .values({ pinId: duplicate.id, userId: from.id });
    const notice = {
      type: "PIN_DUPLICATED" as const,
      typeLabel: "중복",
      targetName: "카페",
    };
    await db.insert(notifications).values([
      {
        ...notice,
        recipientId: from.id,
        payload: { placeId, pinId: duplicate.id },
      },
      { ...notice, recipientId: from.id, key: "same" },
      { ...notice, recipientId: to.id, key: "same" },
    ]);

    const loggedIn = await login(sub, current.authorization);
    const { data: issued } = (await loggedIn.clone().json()) as {
      data: { accessToken: string };
    };
    expect(await signedIn(loggedIn)).toBe(owner);
    expect(await activeProfiles(owner)).toMatchObject([
      { id: to.id, nickname: "기존회원" },
    ]);
    expect(await activeProfiles(current.uid)).toHaveLength(0);
    expect(await activeRoom(from.roomId)).toBeUndefined();
    const saved = await db
      .select()
      .from(pins)
      .where(and(eq(pins.roomId, to.roomId), isNull(pins.deletedAt)));
    expect(saved).toHaveLength(2);
    expect(saved.find((p) => p.id === original.id)?.images).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(saved.find((p) => p.id === unique.id)?.createdBy).toBe(to.id);
    const comments = await db
      .select()
      .from(pinComments)
      .where(
        and(eq(pinComments.pinId, original.id), isNull(pinComments.deletedAt)),
      );
    expect(comments).toHaveLength(2);
    expect(comments.find((c) => c.content === "게스트 기록")).toMatchObject({
      createdBy: to.id,
      authorNickname: "예전닉네임",
      authorAvatar: { color: "pink" },
    });
    expect(comments.find((c) => c.content === "회원 기록")?.createdBy).toBe(
      to.id,
    );
    expect(
      await db
        .select()
        .from(pinAccesses)
        .where(eq(pinAccesses.pinId, original.id)),
    ).toMatchObject([{ userId: to.id }]);
    const inbox = await db
      .select()
      .from(notifications)
      .where(
        and(
          inArray(notifications.recipientId, [from.id, to.id]),
          isNull(notifications.deletedAt),
        ),
      );
    expect(inbox).toHaveLength(2);
    expect(inbox.every((n) => n.recipientId === to.id)).toBe(true);
    expect(inbox.find((n) => n.key === null)?.payload).toEqual({
      placeId,
      pinId: original.id,
    });
    const read = await fetch(`${baseUrl}/api/v1/pins/${original.id}/comments`, {
      headers: { authorization: `Bearer ${issued.accessToken}` },
    });
    expect(read.status).toBe(200);
    const { data: merged } = (await read.json()) as {
      data: {
        content: string;
        author: { nickname: string; avatar: unknown };
      }[];
    };
    expect(
      merged.find((c) => c.content === "게스트 기록")?.author,
    ).toMatchObject({ nickname: "예전닉네임", avatar: { color: "pink" } });
  });

  it("공동방의 방장과 멤버십을 이전하고 초대가 중복되면 기존 회원의 링크를 남긴다", async () => {
    const { current, sub, owner, from, to } = await migrationPair();
    const friend = await seedProfile(randomUUID(), "친구");
    const overlap = await seedRoom(from.id, "shared", [to.id, friend.id]);
    const joined = await seedRoom(friend.id, "shared", [from.id]);
    const links = await db
      .insert(invitations)
      .values([
        { roomId: overlap, invitedBy: from.id, code: generateInvitationCode() },
        { roomId: overlap, invitedBy: to.id, code: generateInvitationCode() },
        {
          roomId: overlap,
          invitedBy: friend.id,
          code: generateInvitationCode(),
        },
        { roomId: joined, invitedBy: from.id, code: generateInvitationCode() },
      ])
      .returning();
    const [pin] = await db
      .insert(pins)
      .values({
        roomId: overlap,
        placeId: await seedPlace(),
        createdBy: from.id,
      })
      .returning();
    await db.insert(pinComments).values({
      pinId: pin.id,
      createdBy: from.id,
      content: "예전 공동방 코멘트",
    });

    expect(await signedIn(await login(sub, current.authorization))).toBe(owner);
    expect((await activeRoom(overlap)).ownerId).toBe(to.id);
    expect((await activeRoom(joined)).ownerId).toBe(friend.id);
    for (const id of [overlap, joined]) {
      const members = await db
        .select()
        .from(roomMembers)
        .where(and(eq(roomMembers.roomId, id), isNull(roomMembers.deletedAt)));
      expect(members.map((m) => m.userId).sort()).toEqual(
        [to.id, friend.id].sort(),
      );
    }
    const activeLinks = await db
      .select()
      .from(invitations)
      .where(
        and(
          inArray(invitations.roomId, [overlap, joined]),
          isNull(invitations.deletedAt),
        ),
      );
    expect(activeLinks).toHaveLength(3);
    const invitedBy = new Map(
      activeLinks.map((link) => [link.code, link.invitedBy]),
    );
    expect(invitedBy.get(links[1].code)).toBe(to.id);
    expect(invitedBy.get(links[2].code)).toBe(friend.id);
    expect(invitedBy.get(links[3].code)).toBe(to.id);
    // 이관 전에 인증만 끝난 초대 발급 요청도 이전 사용자의 링크를 되살릴 수 없다.
    const invites = app.get(InvitationRepository);
    await expect(
      invites.createInvitation(overlap, from.id),
    ).rejects.toMatchObject({
      errorCode: "USER_NOT_REGISTERED",
    });
    expect(await invites.createInvitation(overlap, to.id)).toEqual({
      code: links[1].code,
    });
    expect(
      await db.select().from(pins).where(eq(pins.id, pin.id)),
    ).toMatchObject([{ roomId: overlap, createdBy: to.id, deletedAt: null }]);
    expect(
      await db.select().from(pinComments).where(eq(pinComments.pinId, pin.id)),
    ).toMatchObject([{ createdBy: to.id, deletedAt: null }]);
  });

  it("저장 직후 이관된 중복 핀의 알림은 회원 핀으로 한 번만 연결한다", async () => {
    const { current, sub, owner, from, to } = await migrationPair();
    const placeId = await seedPlace();
    const [original, duplicate] = await db
      .insert(pins)
      .values([
        { roomId: to.roomId, createdBy: to.id, placeId },
        { roomId: from.roomId, createdBy: from.id, placeId },
      ])
      .returning();
    const pending = {
      recipientId: from.id,
      type: "PIN_DUPLICATED" as const,
      typeLabel: "이미 저장해둔 곳이에요",
      targetName: "카페",
      key: randomUUID(),
      payload: { pinId: duplicate.id, placeId },
    };
    const repo = app.get(NotificationRepository);
    const before = await repo.record({ ...pending, key: randomUUID() });
    await db
      .update(authSessions)
      .set({ fcmToken: "current-device" })
      .where(eq(authSessions.id, current.sid));
    expect(await signedIn(await login(sub, current.authorization))).toBe(owner);
    const after = await repo.record(pending);
    if (!before || !after) throw new Error("이관 전후의 알림이 필요합니다.");
    for (const { id } of [before, after]) {
      expect(await repo.findStoredPush(id)).toEqual({
        tokens: ["current-device"],
        payload: { pinId: original.id, placeId },
      });
    }
    expect(await repo.record(pending)).toBeNull();
    expect(
      await db.$count(notifications, eq(notifications.recipientId, from.id)),
    ).toBe(0);
  });

  it("서명 실패 시 이관과 세션 교체를 되돌리고 재시도하면 핀을 한 번만 옮긴다", async () => {
    const { current, sub, owner, from, to } = await migrationPair();
    const [pin] = await db
      .insert(pins)
      .values({
        roomId: from.roomId,
        placeId: await seedPlace(),
        createdBy: from.id,
      })
      .returning();
    const signing = spyOn(access, "sign").mockRejectedValueOnce(
      new Error("테스트 서명 실패"),
    );
    try {
      expect((await login(sub, current.authorization)).status).toBe(500);
    } finally {
      signing.mockRestore();
    }
    expect(await activeProfiles(current.uid)).toMatchObject([{ id: from.id }]);
    expect(await sessionsFor(current.uid)).toMatchObject([{ id: current.sid }]);
    expect(await sessionsFor(owner)).toHaveLength(1);
    const activePins = () =>
      db
        .select()
        .from(pins)
        .where(and(eq(pins.placeId, pin.placeId), isNull(pins.deletedAt)));
    expect(await activePins()).toMatchObject([
      { roomId: from.roomId, createdBy: from.id },
    ]);
    expect(await signedIn(await login(sub, current.authorization))).toBe(owner);
    expect(await activePins()).toMatchObject([
      { roomId: to.roomId, createdBy: to.id },
    ]);
    expect((await login(sub, current.authorization)).status).toBe(401);
  });

  it("두 기기가 서로 다른 기존 계정으로 동시에 로그인해도 한 쪽만 게스트 기록을 받는다", async () => {
    const first = await guest();
    const second = await guest(first.uid);
    const from = await seedProfile(first.uid, "게스트");
    const subs = [randomUUID(), randomUUID()];
    const owners = await Promise.all(
      subs.map(async (sub) => signedIn(await login(sub))),
    );
    const results = await Promise.all([
      login(subs[0], first.authorization),
      login(subs[1], second.authorization),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    const winner = results.findIndex((r) => r.status === 200);
    expect(await signedIn(results[winner])).toBe(owners[winner]);
    expect(await activeProfiles(owners[winner])).toMatchObject([
      { id: from.id },
    ]);
    expect(await activeProfiles(owners[1 - winner])).toHaveLength(0);
    expect(await sessionsFor(first.uid)).toHaveLength(0);
  });
});

describe("POST /auth/login — 게스트가 요청한 장소 추출 작업 이관", () => {
  async function pendingExtraction() {
    const { current, sub, owner, from, to } = await migrationPair();
    const friend = await seedProfile(randomUUID(), "친구");
    const shared = await seedRoom(friend.id, "shared", [from.id]);
    const url = `https://www.instagram.com/p/e2e-${randomUUID()}/`;
    const [source] = await db
      .insert(sources)
      .values({ type: "instagram", originalUrl: url })
      .returning({ id: sources.id });
    const task = {
      roomIds: [from.roomId, shared],
      sourceId: source.id,
      createdBy: from.id,
      url,
      enqueuedAt: new Date().toISOString(),
    };
    const matches: PlaceMatch[] = [
      {
        extracted: {
          placeName: "카페",
          areaName: "서울",
          areaType: "region",
          relation: "",
        },
        images: [],
        geocoding: { status: "fulfilled" },
        matches: [
          {
            provider: "kakao",
            providerPlaceId: randomUUID(),
            placeName: "카페",
            address: "서울",
            coordinate: { lat: 37.5, lng: 127 },
          },
        ],
      },
    ];
    const repo = app.get(PlaceResultRepository);
    const migrate = async () => {
      const response = await login(sub, current.authorization);
      expect(await signedIn(response)).toBe(owner);
    };
    const saved = () =>
      db
        .select({ roomId: pins.roomId, createdBy: pins.createdBy })
        .from(pins)
        .where(eq(pins.sourceId, source.id));
    return { repo, task, matches, migrate, saved, to, shared };
  }

  it("대기 중에 이관하면 회원의 개인방과 기존 공동방에 회원 명의로 한 번씩 저장한다", async () => {
    const { repo, task, matches, migrate, saved, to, shared } =
      await pendingExtraction();
    await migrate();
    await repo.save(task, matches);
    const rows = await saved();
    expect(rows.map((row) => row.roomId).sort()).toEqual(
      [to.roomId, shared].sort(),
    );
    expect(rows.map((row) => row.createdBy)).toEqual([to.id, to.id]);
    await repo.save(task, matches);
    expect(await saved()).toHaveLength(2);
  });

  it("추출 도중 이관하고 공동방을 나가면 저장 시점에 회원 개인방만 남는다", async () => {
    const { repo, task, matches, migrate, saved, to, shared } =
      await pendingExtraction();
    const started = await repo.resolveTask(task);
    if (!started) throw new Error("게스트 작업 누락");
    expect(started.createdBy).toBe(task.createdBy);
    expect(started.roomIds).toContain(shared);
    await migrate();
    await db
      .update(roomMembers)
      .set({ deletedAt: new Date() })
      .where(
        and(eq(roomMembers.roomId, shared), eq(roomMembers.userId, to.id)),
      );
    expect((await repo.resolveTask(task))?.roomIds).toEqual([to.roomId]);
    const result = await repo.save(started, matches);
    expect(result?.task).toMatchObject({
      createdBy: to.id,
      roomIds: [to.roomId],
    });
    expect(await saved()).toEqual([{ roomId: to.roomId, createdBy: to.id }]);
  });

  it("이관받은 회원이 탈퇴하면 대기 중이거나 이미 시작된 작업도 저장하지 않는다", async () => {
    const { repo, task, matches, migrate, saved, to } =
      await pendingExtraction();
    await migrate();
    const started = await repo.resolveTask(task);
    if (!started) throw new Error("이관된 작업 누락");
    await db
      .update(users)
      .set({ deletedAt: new Date() })
      .where(eq(users.id, to.id));
    expect(await repo.resolveTask(task)).toBeUndefined();
    expect(await repo.save(started, matches)).toBeUndefined();
    expect(await saved()).toEqual([]);
  });
});
