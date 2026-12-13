import { Injectable } from "@nestjs/common";
import { and, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { BaseRepository } from "../../infrastructures/db/base.repository";
import { invitations } from "../invitation/invitation.schema";
import { notifications } from "../notification/notification.schema";
import { pins } from "../pin/pin.schema";
import { pinComments } from "../pin/pin-comment.schema";
import { rooms } from "../room/room.schema";
import { roomMembers } from "../room/room-member.schema";
import { users } from "../user/user.schema";
import { ensureActiveSession, lockAccount } from "./account.transaction";
import type { SessionTransaction } from "./account.type";
import { authSessions } from "./auth-session.schema";
import {
  lockIdentities,
  type RevokeApple,
  revokeAppleIdentity,
} from "./identity.transaction";
import { userIdentities } from "./user-identity.schema";

@Injectable()
export class WithdrawalRepository extends BaseRepository {
  async withdraw(authUid: string, sid: string, revokeApple: RevokeApple) {
    await this.db.transaction(async (tx) => {
      await lockAccount(tx, authUid);
      await ensureActiveSession(tx, authUid, sid);
      const identities = await lockIdentities(tx, authUid);
      const apple = identities.find(
        (identity) => identity.provider === "apple",
      );
      if (apple) await revokeAppleIdentity(apple, revokeApple);

      // 공동방에 남긴 핀·코멘트의 FK와 작성 시점 스냅샷은 유지한다.
      const at = new Date();
      const [user] = await tx
        .update(users)
        .set({ deletedAt: at, nickname: "탈퇴한 사용자", avatar: null })
        .where(and(eq(users.authUid, authUid), isNull(users.deletedAt)))
        .returning({ id: users.id });
      if (user) await this.removeProfileData(tx, user.id, at);

      // 프로필을 만들기 전에도 로그인 수단과 기기별 세션은 존재한다.
      await tx.delete(authSessions).where(eq(authSessions.authUid, authUid));
      await tx
        .delete(userIdentities)
        .where(eq(userIdentities.authUid, authUid));
    });
  }

  private async removeProfileData(
    tx: SessionTransaction,
    userId: string,
    at: Date,
  ) {
    const memberships = tx
      .select({ roomId: roomMembers.roomId })
      .from(roomMembers)
      .where(
        and(eq(roomMembers.userId, userId), isNull(roomMembers.deletedAt)),
      );
    // 같은 방의 방장과 다음 멤버가 동시에 탈퇴해도 앞선 위임 결과를 보고 처리한다.
    await tx
      .select({ id: rooms.id })
      .from(rooms)
      .where(
        and(
          isNull(rooms.deletedAt),
          or(eq(rooms.ownerId, userId), inArray(rooms.id, memberships)),
        ),
      )
      .orderBy(rooms.id)
      .for("update");

    await this.transferSharedRooms(tx, userId);
    // 위임하고도 소유자로 남은 방은 개인방 또는 다른 멤버가 없는 공동방이다.
    const closedRooms = await tx
      .update(rooms)
      .set({ deletedAt: at })
      .where(and(eq(rooms.ownerId, userId), isNull(rooms.deletedAt)))
      .returning({ id: rooms.id });
    const closedIds = closedRooms.map((room) => room.id);

    await tx
      .update(roomMembers)
      .set({ deletedAt: at })
      .where(
        and(
          isNull(roomMembers.deletedAt),
          or(
            eq(roomMembers.userId, userId),
            inArray(roomMembers.roomId, closedIds),
          ),
        ),
      );
    await tx
      .update(invitations)
      .set({ deletedAt: at })
      .where(
        and(
          isNull(invitations.deletedAt),
          or(
            eq(invitations.invitedBy, userId),
            inArray(invitations.roomId, closedIds),
          ),
        ),
      );
    await tx
      .update(notifications)
      .set({ deletedAt: at })
      .where(
        and(
          eq(notifications.recipientId, userId),
          isNull(notifications.deletedAt),
        ),
      );

    if (closedIds.length === 0) return;
    await tx
      .update(pins)
      .set({ deletedAt: at })
      .where(and(inArray(pins.roomId, closedIds), isNull(pins.deletedAt)));
    const closedPins = tx
      .select({ id: pins.id })
      .from(pins)
      .where(inArray(pins.roomId, closedIds));
    await tx
      .update(pinComments)
      .set({ deletedAt: at })
      .where(
        and(
          inArray(pinComments.pinId, closedPins),
          isNull(pinComments.deletedAt),
        ),
      );
  }

  private async transferSharedRooms(tx: SessionTransaction, userId: string) {
    const successors = tx
      .selectDistinctOn([roomMembers.roomId], {
        roomId: roomMembers.roomId,
        userId: roomMembers.userId,
      })
      .from(roomMembers)
      .innerJoin(rooms, eq(rooms.id, roomMembers.roomId))
      .innerJoin(users, eq(users.id, roomMembers.userId))
      .where(
        and(
          eq(rooms.ownerId, userId),
          eq(rooms.type, "shared"),
          isNull(rooms.deletedAt),
          ne(roomMembers.userId, userId),
          isNull(roomMembers.deletedAt),
          isNull(users.deletedAt),
        ),
      )
      .orderBy(roomMembers.roomId, roomMembers.joinedAt, roomMembers.userId)
      .as("successors");
    await tx
      .update(rooms)
      .set({ ownerId: successors.userId })
      .from(successors)
      .where(eq(rooms.id, successors.roomId));
  }
}
