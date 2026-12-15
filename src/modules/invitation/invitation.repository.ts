import { HttpStatus, Injectable } from "@nestjs/common";
import { and, count, eq, isNull } from "drizzle-orm";
import { AppException } from "../../common/exceptions/app.exception";
import { DatabaseService } from "../../infrastructures/db/database.service";
import { pins } from "../pin/pin.schema";
import { rooms } from "../room/room.schema";
import { lockActiveRoom } from "../room/room.transaction";
import { roomMembers } from "../room/room-member.schema";
import { type UserAvatar, users } from "../user/user.schema";
import { lockActiveUser } from "../user/user.transaction";
import { invitations } from "./invitation.schema";
import { generateInvitationCode } from "./invitation.util";

@Injectable()
export class InvitationRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  private get db() {
    return this.databaseService.db;
  }

  async createInvitation(
    roomId: string,
    invitedBy: string,
    nextCode: () => string = generateInvitationCode,
  ): Promise<{ code: string }> {
    return this.db.transaction(async (tx) => {
      await lockActiveUser(tx, invitedBy);
      const room = await lockActiveRoom(tx, roomId);
      if (!room) {
        throw new AppException(
          "ROOM_NOT_FOUND",
          "방을 찾을 수 없습니다.",
          HttpStatus.NOT_FOUND,
        );
      }
      if (room.type === "personal") {
        throw new AppException(
          "PERSONAL_ROOM_NOT_ALLOWED",
          "개인방은 초대할 수 없습니다.",
          HttpStatus.FORBIDDEN,
        );
      }

      // 나가기와 탈퇴가 끝난 뒤에는 기존 초대도 돌려주지 않는다.
      const [member] = await tx
        .select({ code: invitations.code })
        .from(roomMembers)
        .leftJoin(
          invitations,
          and(
            eq(invitations.roomId, roomMembers.roomId),
            eq(invitations.invitedBy, roomMembers.userId),
            isNull(invitations.deletedAt),
          ),
        )
        .where(
          and(
            eq(roomMembers.roomId, roomId),
            eq(roomMembers.userId, invitedBy),
            isNull(roomMembers.deletedAt),
          ),
        );
      if (!member) {
        throw new AppException(
          "NOT_ROOM_MEMBER",
          "방의 멤버가 아닙니다.",
          HttpStatus.FORBIDDEN,
        );
      }
      if (member.code) return { code: member.code };

      // 같은 방은 직렬화되므로 다른 방에서 이미 쓴 코드만 재시도한다.
      const maxAttempts = 5;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const [created] = await tx
          .insert(invitations)
          .values({ roomId, invitedBy, code: nextCode() })
          .onConflictDoNothing({ target: invitations.code })
          .returning({ code: invitations.code });
        if (created) return created;
      }
      throw new Error(
        `초대 코드를 ${maxAttempts}회 시도했지만 비어 있는 값을 찾지 못했습니다.`,
      );
    });
  }

  // 삭제된 방은 조인에서 함께 걸러집니다.
  async findActiveInvitationByCode(code: string) {
    const [invitation] = await this.db
      .select({
        roomId: rooms.id,
        roomType: rooms.type,
        name: rooms.name,
        description: rooms.description,
        color: rooms.color,
        inviterNickname: users.nickname,
        inviterAvatar: users.avatar,
      })
      .from(invitations)
      .innerJoin(
        rooms,
        and(eq(invitations.roomId, rooms.id), isNull(rooms.deletedAt)),
      )
      .innerJoin(
        users,
        and(eq(invitations.invitedBy, users.id), isNull(users.deletedAt)),
      )
      .where(and(eq(invitations.code, code), isNull(invitations.deletedAt)))
      .limit(1);

    return invitation;
  }

  async countActiveMembers(roomId: string): Promise<number> {
    const [row] = await this.db
      .select({ value: count() })
      .from(roomMembers)
      .where(
        and(eq(roomMembers.roomId, roomId), isNull(roomMembers.deletedAt)),
      );

    return row?.value ?? 0;
  }

  async countActivePins(roomId: string): Promise<number> {
    const [row] = await this.db
      .select({ value: count() })
      .from(pins)
      .where(and(eq(pins.roomId, roomId), isNull(pins.deletedAt)));

    return row?.value ?? 0;
  }

  async findMemberAvatars(
    roomId: string,
    limit: number,
  ): Promise<Array<{ avatar: UserAvatar | null }>> {
    return this.db
      .select({ avatar: users.avatar })
      .from(roomMembers)
      .innerJoin(users, eq(roomMembers.userId, users.id))
      .where(and(eq(roomMembers.roomId, roomId), isNull(roomMembers.deletedAt)))
      .orderBy(roomMembers.joinedAt)
      .limit(limit);
  }

  async findActiveMemberIds(roomId: string): Promise<string[]> {
    const rows = await this.db
      .select({ userId: roomMembers.userId })
      .from(roomMembers)
      .where(
        and(eq(roomMembers.roomId, roomId), isNull(roomMembers.deletedAt)),
      );
    return rows.map((row) => row.userId);
  }

  /** 실제로 합류한 요청만 알림을 보낸다. 방이나 초대가 사라졌다면 undefined. */
  async addMember(
    roomId: string,
    userId: string,
    inviteCode: string,
  ): Promise<boolean | undefined> {
    return this.db.transaction(async (tx) => {
      await lockActiveUser(tx, userId);
      const room = await lockActiveRoom(tx, roomId);
      if (!room) return undefined;

      // 최초 조회 이후 초대자가 탈퇴하면 방은 남아도 초대는 만료된다.
      const [invite] = await tx
        .select({ id: invitations.id })
        .from(invitations)
        .where(
          and(
            eq(invitations.roomId, roomId),
            eq(invitations.code, inviteCode),
            isNull(invitations.deletedAt),
          ),
        )
        .for("share");
      if (!invite) return undefined;

      const [added] = await tx
        .insert(roomMembers)
        .values({ roomId, userId })
        .onConflictDoNothing()
        .returning({ id: roomMembers.id });
      return !!added;
    });
  }
}
