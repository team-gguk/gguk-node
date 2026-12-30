import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { AppModule } from "../../../src/app.module";
import { AppException } from "../../../src/common/exceptions/app.exception";
import { AccessTokenService } from "../../../src/infrastructures/auth/access-token.service";
import { DatabaseService } from "../../../src/infrastructures/db/database.service";
import { SocialVerifier } from "../../../src/infrastructures/social/social-verifier";
import { authSessions } from "../../../src/modules/account/auth-session.schema";
import { SessionService } from "../../../src/modules/account/session.service";
import { userIdentities } from "../../../src/modules/account/user-identity.schema";
import { InvitationRepository } from "../../../src/modules/invitation/invitation.repository";
import { invitations } from "../../../src/modules/invitation/invitation.schema";
import { generateInvitationCode } from "../../../src/modules/invitation/invitation.util";
import { NotificationRepository } from "../../../src/modules/notification/notification.repository";
import { notifications } from "../../../src/modules/notification/notification.schema";
import { pins } from "../../../src/modules/pin/pin.schema";
import { pinComments } from "../../../src/modules/pin/pin-comment.schema";
import { places } from "../../../src/modules/place/place.schema";
import { RoomRepository } from "../../../src/modules/room/room.repository";
import { rooms } from "../../../src/modules/room/room.schema";
import { roomMembers } from "../../../src/modules/room/room-member.schema";
import { users } from "../../../src/modules/user/user.schema";
import { authHeaders, withFakeTokenVerifier } from "../../auth";
import { startApp } from "../../start-app";

let app: INestApplication;
let baseUrl: string;
let db: DatabaseService["db"];
let sessions: SessionService;
const revokeApple = mock(async (_token: string, _clientId: string) => {});

beforeAll(async () => {
  ({ app, baseUrl } = await startApp(
    withFakeTokenVerifier(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(SocialVerifier)
      .useValue({
        async verify({ idToken }: { idToken: string }) {
          return { provider: "google", sub: idToken };
        },
        revokeApple,
      }),
  ));
  db = app.get(DatabaseService).db;
  sessions = app.get(SessionService);
});
afterAll(async () => {
  await app.close();
});

async function login(sub: string = randomUUID()) {
  const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "google", idToken: sub }),
  });
  expect(response.status).toBe(200);
  const { data } = (await response.json()) as { data: { accessToken: string } };
  const { uid } = await app.get(AccessTokenService).verify(data.accessToken);
  return { sub, uid, bearer: `Bearer ${data.accessToken}` };
}

function register(authorization: string) {
  return fetch(`${baseUrl}/api/v1/users`, {
    method: "POST",
    headers: { authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ nickname: "테스트", avatar: { color: "red" } }),
  });
}

function withdraw(authorization: string) {
  return fetch(`${baseUrl}/api/v1/users/me`, {
    method: "DELETE",
    headers: { authorization },
  });
}

function join(roomId: string, authorization: string, inviteCode: string) {
  return fetch(`${baseUrl}/api/v1/rooms/${roomId}/members`, {
    method: "POST",
    headers: { authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ inviteCode }),
  });
}

async function sharedRoomWithMember() {
  const [owner, member] = await Promise.all([login(), login()]);
  const [ownerProfile, memberProfile] = await db
    .insert(users)
    .values([
      { authUid: owner.uid, nickname: "방장" },
      { authUid: member.uid, nickname: "참여자" },
    ])
    .returning();
  const [room] = await db
    .insert(rooms)
    .values({
      ownerId: ownerProfile.id,
      type: "shared",
      name: "공동방",
      color: "red",
    })
    .returning();
  await db.insert(roomMembers).values([
    { roomId: room.id, userId: ownerProfile.id },
    { roomId: room.id, userId: memberProfile.id, joinedAt: new Date(1000) },
  ]);
  return { room, owner, member, memberId: memberProfile.id };
}

const sessionsFor = (uid: string) =>
  db.select().from(authSessions).where(eq(authSessions.authUid, uid));
const identitiesFor = (uid: string) =>
  db.select().from(userIdentities).where(eq(userIdentities.authUid, uid));

describe("DELETE /api/v1/users/me", () => {
  it("Firebase 토큰은 Apple 폐기 전에 거절하고 꾹 세션과 연결을 유지한다", async () => {
    const { uid } = await login();
    await db.insert(userIdentities).values({
      authUid: uid,
      provider: "apple",
      providerSub: randomUUID(),
      appleRefreshToken: "test-refresh",
      appleClientId: "test.app",
    });
    revokeApple.mockClear();
    const response = await withdraw(authHeaders(uid).Authorization);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      errorCode: "GGUK_SESSION_REQUIRED",
    });
    expect(revokeApple).not.toHaveBeenCalled();
    expect(await sessionsFor(uid)).toHaveLength(1);
    expect(await identitiesFor(uid)).toHaveLength(2);
  });

  it("게스트도 꾹 세션으로 탈퇴할 수 있고 이전 토큰으로는 재등록할 수 없다", async () => {
    const uid = randomUUID();
    const pair = await sessions.issue(uid);
    const bearer = `Bearer ${pair.accessToken}`;
    expect((await register(bearer)).status).toBe(201);
    expect((await withdraw(bearer)).status).toBe(200);
    expect((await register(bearer)).status).toBe(401);
    expect(await sessionsFor(uid)).toHaveLength(0);
    await expect(sessions.refresh(pair.refreshToken)).rejects.toMatchObject({
      errorCode: "INVALID_REFRESH_TOKEN",
    });
  });

  it("프로필 생성 전에도 탈퇴할 수 있고 같은 소셜 로그인은 새 계정으로 시작한다", async () => {
    const { uid, sub, bearer } = await login();
    const result = await withdraw(bearer);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ data: { ok: true } });
    expect(await sessionsFor(uid)).toHaveLength(0);
    expect(await identitiesFor(uid)).toHaveLength(0);
    expect((await register(bearer)).status).toBe(401);
    const next = await login(sub);
    expect(next.uid).not.toBe(uid);
    expect((await register(next.bearer)).status).toBe(201);
  });

  it("만료되거나 폐기된 세션으로는 탈퇴할 수 없다", async () => {
    const { uid, bearer } = await login();
    await db
      .update(authSessions)
      .set({ expiresAt: new Date(0) })
      .where(eq(authSessions.authUid, uid));
    expect((await withdraw(bearer)).status).toBe(401);
    await db.delete(authSessions).where(eq(authSessions.authUid, uid));
    expect((await withdraw(bearer)).status).toBe(401);
    expect(await identitiesFor(uid)).toHaveLength(1);
  });

  it("Apple 폐기 실패 시 데이터를 보존하고 재시도 시 모든 세션과 소셜 연결을 정리한다", async () => {
    const { uid, bearer } = await login();
    expect((await register(bearer)).status).toBe(201);
    const other = await sessions.issue(uid);
    await db
      .update(authSessions)
      .set({ fcmToken: "other-device" })
      .where(eq(authSessions.id, other.refreshToken.split(".")[0]));
    await db.insert(userIdentities).values({
      authUid: uid,
      provider: "apple",
      providerSub: randomUUID(),
      appleRefreshToken: "test-refresh",
      appleClientId: "test.app",
    });
    const profile = async () => {
      const [row] = await db.select().from(users).where(eq(users.authUid, uid));
      return row;
    };
    revokeApple.mockClear();
    revokeApple.mockRejectedValueOnce(
      new AppException("PROVIDER_UNAVAILABLE", "폐기 실패", 502),
    );
    const failed = await withdraw(bearer);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({
      errorCode: "PROVIDER_UNAVAILABLE",
    });
    expect(await profile()).toMatchObject({
      nickname: "테스트",
      avatar: { color: "red" },
      deletedAt: null,
    });
    expect(await identitiesFor(uid)).toHaveLength(2);
    const previous = await sessionsFor(uid);
    expect(previous).toHaveLength(2);
    expect(previous.map((s) => s.fcmToken)).toContain("other-device");

    const results = await Promise.all([
      withdraw(bearer),
      withdraw(`Bearer ${other.accessToken}`),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    expect(revokeApple.mock.calls).toEqual([
      ["test-refresh", "test.app"],
      ["test-refresh", "test.app"],
    ]);
    expect(await profile()).toMatchObject({
      nickname: "탈퇴한 사용자",
      avatar: null,
      deletedAt: expect.any(Date),
    });
    expect(await sessionsFor(uid)).toHaveLength(0);
    expect(await identitiesFor(uid)).toHaveLength(0);
  });

  it("방장과 마지막 멤버가 동시에 탈퇴하면 공동방이 남지 않는다", async () => {
    const { room, owner, member } = await sharedRoomWithMember();
    const responses = await Promise.all([
      withdraw(owner.bearer),
      withdraw(member.bearer),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect(
      await db.$count(
        rooms,
        and(eq(rooms.id, room.id), isNull(rooms.deletedAt)),
      ),
    ).toBe(0);
    expect(
      await db.$count(
        roomMembers,
        and(eq(roomMembers.roomId, room.id), isNull(roomMembers.deletedAt)),
      ),
    ).toBe(0);
  });

  it("방 편집 중 방장이 탈퇴하면 위임이 끝난 방에 이전 방장의 변경을 반영하지 않는다", async () => {
    const { room, owner, memberId } = await sharedRoomWithMember();
    const repository = app.get(RoomRepository);
    const find = repository.findActiveById.bind(repository);
    const read = spyOn(repository, "findActiveById").mockImplementationOnce(
      async (id) => {
        const snapshot = await find(id);
        await withdraw(owner.bearer);
        return snapshot;
      },
    );
    try {
      const response = await fetch(`${baseUrl}/api/v1/rooms/${room.id}`, {
        method: "PATCH",
        headers: {
          authorization: owner.bearer,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "수정한 이름" }),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        errorCode: "NOT_ROOM_OWNER",
      });
      expect(await find(room.id)).toMatchObject({
        ownerId: memberId,
        name: room.name,
      });
    } finally {
      read.mockRestore();
    }
  });

  it("탈퇴 후 뒤늦게 도착한 저장 실패 알림은 기록하지 않는다", async () => {
    const { room, owner } = await sharedRoomWithMember();
    expect((await withdraw(owner.bearer)).status).toBe(200);

    const saved = await app.get(NotificationRepository).record({
      recipientId: room.ownerId,
      type: "SAVE_FAILED",
      typeLabel: "저장 실패",
      targetName: "카페",
    });
    expect(saved).toBeNull();
  });

  it("방 나가기 도중 기존 방장이 탈퇴하면 새 방장은 위임 없이 나갈 수 없다", async () => {
    const { room, owner, member, memberId } = await sharedRoomWithMember();
    const [survivor] = await db
      .insert(users)
      .values({ authUid: randomUUID(), nickname: "남은멤버" })
      .returning();
    await db
      .insert(roomMembers)
      .values({ roomId: room.id, userId: survivor.id });

    // 나가기 요청이 방을 읽은 직후 기존 방장이 탈퇴해 요청자가 방장으로 바뀐다.
    const repository = app.get(RoomRepository);
    const findRoom = repository.findActiveByIdForUser.bind(repository);
    let withdrawalStatus: number | undefined;
    const read = spyOn(
      repository,
      "findActiveByIdForUser",
    ).mockImplementationOnce(async (roomId, userId) => {
      const previous = await findRoom(roomId, userId);
      withdrawalStatus = (await withdraw(owner.bearer)).status;
      return previous;
    });
    try {
      const response = await fetch(
        `${baseUrl}/api/v1/rooms/${room.id}/members/me`,
        {
          method: "DELETE",
          headers: { authorization: member.bearer },
        },
      );
      expect(withdrawalStatus).toBe(200);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        errorCode: "OWNER_TRANSFER_REQUIRED",
      });
    } finally {
      read.mockRestore();
    }
    expect(await findRoom(room.id, memberId)).toMatchObject({
      ownerId: memberId,
      isMember: true,
      memberCount: 2,
    });
    expect((await findRoom(room.id, survivor.id))?.isMember).toBe(true);
  });

  it("인증 후 탈퇴가 먼저 완료되면 방 생성·재가입을 저장하지 않는다", async () => {
    const { room, member, memberId } = await sharedRoomWithMember();
    const invites = app.get(InvitationRepository);
    const { code } = await invites.createInvitation(room.id, room.ownerId);
    expect((await withdraw(member.bearer)).status).toBe(200);

    // 이미 가드를 통과한 요청이 가진 기존 프로필 ID로 저장을 시도한다.
    const missing = { errorCode: "USER_NOT_REGISTERED" };
    await expect(
      app.get(RoomRepository).createSharedRoom(memberId, {
        name: "뒤늦게 생성한 방",
        color: "red",
        description: null,
      }),
    ).rejects.toMatchObject(missing);
    await expect(
      invites.addMember(room.id, memberId, code),
    ).rejects.toMatchObject(missing);
  });

  it("합류 요청이 초대 코드를 읽은 직후 발급자가 탈퇴하면 방이 남아도 가입되지 않는다", async () => {
    const { room, member, memberId } = await sharedRoomWithMember();
    const newcomer = await login();
    expect((await register(newcomer.bearer)).status).toBe(201);
    const invites = app.get(InvitationRepository);
    const { code } = await invites.createInvitation(room.id, memberId);
    const find = invites.findActiveInvitationByCode.bind(invites);
    const read = spyOn(
      invites,
      "findActiveInvitationByCode",
    ).mockImplementationOnce(async (value) => {
      const previous = await find(value);
      await withdraw(member.bearer);
      return previous;
    });
    try {
      const response = await join(room.id, newcomer.bearer, code);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        errorCode: "INVITATION_NOT_FOUND",
      });
    } finally {
      read.mockRestore();
    }
    expect(await invites.findActiveMemberIds(room.id)).toEqual([room.ownerId]);
  });

  it("동시 재합류는 한 번만 알림을 남기고 방이 사라진 뒤엔 가입되지 않는다", async () => {
    const { room, member, memberId } = await sharedRoomWithMember();
    const invites = app.get(InvitationRepository);
    const repo = app.get(RoomRepository);
    const { code } = await invites.createInvitation(room.id, room.ownerId);
    await repo.leaveSharedRoom(room.id, memberId, new Date());
    await expect(
      invites.createInvitation(room.id, memberId),
    ).rejects.toMatchObject({ errorCode: "NOT_ROOM_MEMBER" });
    const responses = await Promise.all([
      join(room.id, member.bearer, code),
      join(room.id, member.bearer, code),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(
      await db.$count(
        notifications,
        and(
          eq(notifications.recipientId, memberId),
          eq(notifications.type, "ROOM_JOINED_SELF"),
        ),
      ),
    ).toBe(1);
    expect(
      await db.$count(
        notifications,
        and(
          eq(notifications.recipientId, room.ownerId),
          eq(notifications.type, "ROOM_MEMBER_JOINED"),
        ),
      ),
    ).toBe(1);

    await repo.leaveSharedRoom(room.id, memberId, new Date());
    await repo.leaveSharedRoom(room.id, room.ownerId, new Date());
    expect(await invites.addMember(room.id, memberId, code)).toBeUndefined();
    expect(await invites.findActiveMemberIds(room.id)).toEqual([]);
  });

  it("개인방과 혼자 남은 방은 삭제하고 공동방은 가장 먼저 들어온 활성 멤버에게 넘긴다", async () => {
    const { uid, bearer } = await login();
    const [owner, first, last, former] = await db
      .insert(users)
      .values([
        { authUid: uid, nickname: "방장" },
        { authUid: randomUUID(), nickname: "첫멤버" },
        { authUid: randomUUID(), nickname: "새멤버" },
        { authUid: randomUUID(), nickname: "나간멤버" },
      ])
      .returning();
    const [personal, solo, shared, joined] = await db
      .insert(rooms)
      .values([
        { ownerId: owner.id, type: "personal", name: "개인방", color: "gray" },
        { ownerId: owner.id, type: "shared", name: "혼자남은방", color: "red" },
        {
          ownerId: owner.id,
          type: "shared",
          name: "함께쓰는방",
          color: "blue",
        },
        { ownerId: last.id, type: "shared", name: "참여한방", color: "green" },
      ])
      .returning();
    await db.insert(roomMembers).values([
      ...[personal, solo, shared, joined].map((r) => ({
        roomId: r.id,
        userId: owner.id,
      })),
      {
        roomId: shared.id,
        userId: former.id,
        joinedAt: new Date(0),
        deletedAt: new Date(),
      },
      { roomId: shared.id, userId: last.id, joinedAt: new Date(2000) },
      { roomId: shared.id, userId: first.id, joinedAt: new Date(1000) },
      { roomId: joined.id, userId: last.id },
    ]);
    const [place] = await db
      .insert(places)
      .values({
        provider: "kakao",
        providerPlaceId: randomUUID(),
        name: "카페",
        address: "서울",
        lat: 37,
        lng: 127,
      })
      .returning();
    const saved = await db
      .insert(pins)
      .values(
        [personal, solo, shared, joined].map((room) => ({
          roomId: room.id,
          placeId: place.id,
          createdBy: owner.id,
        })),
      )
      .returning();
    await db.insert(pinComments).values(
      saved.map((pin) => ({
        pinId: pin.id,
        createdBy: owner.id,
        content: "코멘트",
        authorNickname: "방장",
      })),
    );
    await db.insert(invitations).values(
      [owner, first].map((member) => ({
        roomId: shared.id,
        invitedBy: member.id,
        code: generateInvitationCode(),
      })),
    );
    await db.insert(notifications).values({
      recipientId: owner.id,
      type: "ROOM_JOINED_SELF",
      typeLabel: "참여",
      targetName: joined.name,
    });

    expect((await withdraw(bearer)).status).toBe(200);
    const activeRooms = await db
      .select()
      .from(rooms)
      .where(
        and(
          inArray(rooms.id, [personal.id, solo.id, shared.id, joined.id]),
          isNull(rooms.deletedAt),
        ),
      );
    expect(activeRooms).toHaveLength(2);
    expect(activeRooms.find((r) => r.id === shared.id)?.ownerId).toBe(first.id);
    expect(activeRooms.find((r) => r.id === joined.id)?.ownerId).toBe(last.id);
    expect(
      await db.$count(
        roomMembers,
        and(eq(roomMembers.userId, owner.id), isNull(roomMembers.deletedAt)),
      ),
    ).toBe(0);
    expect(
      await db.$count(
        roomMembers,
        and(eq(roomMembers.roomId, shared.id), isNull(roomMembers.deletedAt)),
      ),
    ).toBe(2);
    expect(
      await db.$count(
        notifications,
        and(
          eq(notifications.recipientId, owner.id),
          isNull(notifications.deletedAt),
        ),
      ),
    ).toBe(0);
    const links = await db
      .select()
      .from(invitations)
      .where(
        and(eq(invitations.roomId, shared.id), isNull(invitations.deletedAt)),
      );
    expect(links.map((link) => link.invitedBy)).toEqual([first.id]);
    const remaining = await db
      .select()
      .from(pins)
      .where(and(eq(pins.createdBy, owner.id), isNull(pins.deletedAt)));
    expect(remaining.map((p) => p.roomId).sort()).toEqual(
      [shared.id, joined.id].sort(),
    );
    const comments = await db
      .select()
      .from(pinComments)
      .where(
        and(eq(pinComments.createdBy, owner.id), isNull(pinComments.deletedAt)),
      );
    expect(comments.map((c) => c.pinId).sort()).toEqual(
      remaining.map((p) => p.id).sort(),
    );
    expect(comments.map((c) => c.authorNickname)).toEqual(["방장", "방장"]);
  });

  it("탈퇴한 작성자의 코멘트만 탈퇴한 사용자로 보이고 다른 작성자는 작성 시점 정보를 유지한다", async () => {
    const [withdrawing, reader, third] = await Promise.all([
      login(),
      login(),
      login(),
    ]);
    const [withdrawingProfile, readerProfile, thirdProfile] = await db
      .insert(users)
      .values([
        {
          authUid: withdrawing.uid,
          nickname: "탈퇴예정",
          avatar: { color: "red" },
        },
        { authUid: reader.uid, nickname: "남은멤버" },
        {
          authUid: third.uid,
          nickname: "현재닉네임",
          avatar: { color: "blue" },
        },
      ])
      .returning();
    const [room] = await db
      .insert(rooms)
      .values({
        ownerId: readerProfile.id,
        type: "shared",
        name: "공동방",
        color: "red",
      })
      .returning();
    await db.insert(roomMembers).values(
      [withdrawingProfile, readerProfile, thirdProfile].map((profile) => ({
        roomId: room.id,
        userId: profile.id,
      })),
    );
    const [place] = await db
      .insert(places)
      .values({
        provider: "kakao",
        providerPlaceId: randomUUID(),
        name: "카페",
        address: "서울",
        lat: 37,
        lng: 127,
      })
      .returning();
    const [pin] = await db
      .insert(pins)
      .values({
        roomId: room.id,
        placeId: place.id,
        createdBy: readerProfile.id,
      })
      .returning();
    await db.insert(pinComments).values([
      {
        pinId: pin.id,
        createdBy: withdrawingProfile.id,
        content: "탈퇴 전 코멘트",
        authorNickname: "예전닉",
        authorAvatar: { color: "pink" },
      },
      {
        pinId: pin.id,
        createdBy: thirdProfile.id,
        content: "세 번째 코멘트",
        authorNickname: "스냅샷닉",
        authorAvatar: { color: "green" },
      },
    ]);
    const readComments = async () => {
      const response = await fetch(
        `${baseUrl}/api/v1/pins/${pin.id}/comments`,
        { headers: { authorization: reader.bearer } },
      );
      expect(response.status).toBe(200);
      return (await response.json()).data as {
        id: string;
        content: string;
        author: {
          id: string;
          nickname: string;
          avatar: { color: string } | null;
        };
      }[];
    };
    const byContent = (
      comments: Awaited<ReturnType<typeof readComments>>,
      content: string,
    ) => comments.find((comment) => comment.content === content);

    const before = await readComments();
    expect(byContent(before, "탈퇴 전 코멘트")?.author).toMatchObject({
      nickname: "예전닉",
      avatar: { color: "pink" },
    });

    expect((await withdraw(withdrawing.bearer)).status).toBe(200);
    const after = await readComments();
    expect(after.map((c) => [c.id, c.content]).sort()).toEqual(
      before.map((c) => [c.id, c.content]).sort(),
    );
    expect(byContent(after, "탈퇴 전 코멘트")?.author).toMatchObject({
      id: withdrawingProfile.id,
      nickname: "탈퇴한 사용자",
      avatar: null,
    });
    expect(byContent(after, "세 번째 코멘트")?.author).toMatchObject({
      id: thirdProfile.id,
      nickname: "스냅샷닉",
      avatar: { color: "green" },
    });
  });
});
