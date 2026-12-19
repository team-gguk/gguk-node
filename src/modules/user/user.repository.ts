import { Injectable } from "@nestjs/common";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { invalidToken } from "../../infrastructures/auth/token-verifier";
import { BaseRepository } from "../../infrastructures/db/base.repository";
import {
  ensureActiveSession,
  lockAccount,
} from "../account/account.transaction";
import {
  activeSession,
  authSessions,
  legacySessionId,
} from "../account/auth-session.schema";
import { userIdentities } from "../account/user-identity.schema";
import { rooms } from "../room/room.schema";
import { roomMembers } from "../room/room-member.schema";
import { users } from "./user.schema";
import type {
  CreateUserInput,
  PersonalRoomInput,
  PushTokenInput,
  PushTokenTarget,
  UpdateProfileInput,
  UserProfileRow,
} from "./user.type";

/**
 * 프로필 응답에 노출하는 컬럼 집합. drizzle은 entity 클래스 없이 테이블
 * 정의가 곧 스키마라, 내부 컬럼(auth_uid·deleted_at 등)이 응답에 새지
 * 않도록 select 대상 컬럼을 상수로 고정한다.
 */
const USER_PROFILE_COLUMNS = {
  id: users.id,
  nickname: users.nickname,
  avatar: users.avatar,
  createdAt: users.createdAt,
};

@Injectable()
export class UserRepository extends BaseRepository {
  /**
   * 유저 + 개인방 + 본인 멤버십을 한 트랜잭션으로 생성한다.
   *
   * 방 생성이지만 room 쪽이 아닌 여기에 두는 이유: 온보딩(유저 등록)의
   * 부속 절차라 유저 insert와 원자적으로 묶여야 하고, 트랜잭션을 repository
   * 메서드 안에서 여는 컨벤션상 다른 repository를 조합할 수 없어서다.
   * 공동방 생성은 RoomRepository.createSharedRoom이 별도로 담당한다.
   */
  async createWithPersonalRoom(
    user: CreateUserInput,
    personalRoom: PersonalRoomInput,
    sid: string | null,
  ): Promise<UserProfileRow | undefined> {
    return await this.db.transaction(async (tx) => {
      // 이관·탈퇴를 기다린 요청이 폐기된 세션으로 프로필을 다시 만들지 않도록 한다.
      await lockAccount(tx, user.authUid);
      // 구버전 앱의 프로필 등록은 Firebase 인증만으로도 가능하다.
      if (sid !== null) await ensureActiveSession(tx, user.authUid, sid);
      const [created] = await tx
        .insert(users)
        .values(user)
        .returning(USER_PROFILE_COLUMNS);
      if (!created) {
        return undefined;
      }

      const [room] = await tx
        .insert(rooms)
        .values({
          ownerId: created.id,
          type: "personal",
          name: personalRoom.name,
          color: personalRoom.color,
        })
        .returning({ id: rooms.id });
      if (!room) {
        // 유저만 남는 부분 커밋을 막는다 — insert 성공 시 행이 반환되므로 도달하지 않는 방어 경로
        tx.rollback();
      }

      await tx
        .insert(roomMembers)
        .values({ roomId: room.id, userId: created.id });

      return created;
    });
  }

  async findIdentities(userId: string) {
    return this.db
      .select({
        provider: userIdentities.provider,
        linkedAt: userIdentities.linkedAt,
      })
      .from(users)
      .innerJoin(userIdentities, eq(userIdentities.authUid, users.authUid))
      .where(eq(users.id, userId))
      .orderBy(userIdentities.linkedAt, userIdentities.provider);
  }

  async findActiveById(userId: string): Promise<UserProfileRow | undefined> {
    const [row] = await this.db
      .select(USER_PROFILE_COLUMNS)
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1);
    return row;
  }

  async updateActiveById(
    userId: string,
    patch: UpdateProfileInput,
  ): Promise<UserProfileRow | undefined> {
    const [row] = await this.db
      .update(users)
      .set(patch)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .returning(USER_PROFILE_COLUMNS);
    return row;
  }

  async updatePushToken(
    target: PushTokenTarget,
    input: PushTokenInput,
  ): Promise<void> {
    const { token, appVersion, platform } = input;
    const { authUid } = target;
    await this.db.transaction(async (tx) => {
      if ("legacyUserId" in target) {
        // 인증 직후 이관·탈퇴가 완료됐다면 이전 프로필의 푸시 전용 세션을 되살리지 않는다.
        await lockAccount(tx, authUid);
        const [user] = await tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.id, target.legacyUserId),
              eq(users.authUid, authUid),
              isNull(users.deletedAt),
            ),
          )
          .for("share");
        if (!user) throw invalidToken();
      }
      // 같은 기기가 이전에 쓰던 계정이나 세션에서 토큰을 회수한다.
      // 레거시 대상 행은 아래 upsert에서 기존 토큰과 비교해야 하므로 비우지 않는다.
      await tx
        .update(authSessions)
        .set({ fcmToken: null })
        .where(
          and(
            eq(authSessions.fcmToken, token),
            "legacyUserId" in target
              ? ne(authSessions.id, legacySessionId(authUid))
              : undefined,
          ),
        );

      if ("sid" in target) {
        const [session] = await tx
          .update(authSessions)
          .set({ fcmToken: token, appVersion, platform })
          .where(activeSession(authUid, target.sid))
          .returning({ id: authSessions.id });
        // 세션이 없으면(로그아웃으로 지워짐) 예외로 트랜잭션을 롤백해서 위의 회수도 취소한다.
        if (!session) throw invalidToken();
        return;
      }
      await tx
        .insert(authSessions)
        .values({
          id: legacySessionId(authUid),
          authUid,
          fcmToken: token,
          appVersion,
          platform,
          expiresAt: new Date("9999-12-31"),
        })
        .onConflictDoUpdate({
          target: authSessions.id,
          // 레거시 세션은 계정당 한 행이라 다른 기기가 덮어쓸 수 있다. 값이 생략되면
          // 같은 토큰일 때만 이전 값을 유지하고, 토큰이 바뀌면 이전 기기의 값을 비운다.
          set: {
            fcmToken: token,
            appVersion:
              appVersion ??
              sql`CASE WHEN ${eq(authSessions.fcmToken, token)} THEN ${authSessions.appVersion} ELSE NULL END`,
            platform:
              platform ??
              sql`CASE WHEN ${eq(authSessions.fcmToken, token)} THEN ${authSessions.platform} ELSE NULL END`,
          },
        });
    });
  }
}
