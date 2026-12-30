import { Injectable } from "@nestjs/common";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { DatabaseService } from "../../infrastructures/db/database.service";
import { pins } from "../pin/pin.schema";
import { lockMemberPin } from "../pin/pin.transaction";
import { pinComments } from "../pin/pin-comment.schema";
import { type RoomType, rooms } from "../room/room.schema";
import { roomMembers } from "../room/room-member.schema";
import { type UserAvatar, users } from "../user/user.schema";

@Injectable()
export class CommentRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  private get db() {
    return this.databaseService.db;
  }

  async findActivePin(
    pinId: string,
  ): Promise<{ id: string; roomId: string; roomType: RoomType } | undefined> {
    const [pin] = await this.db
      .select({ id: pins.id, roomId: pins.roomId, roomType: rooms.type })
      .from(pins)
      .innerJoin(rooms, and(eq(pins.roomId, rooms.id), isNull(rooms.deletedAt)))
      .where(and(eq(pins.id, pinId), isNull(pins.deletedAt)))
      .limit(1);

    return pin;
  }

  async hasActiveMembership(roomId: string, userId: string): Promise<boolean> {
    const [membership] = await this.db
      .select({ id: roomMembers.id })
      .from(roomMembers)
      .where(
        and(
          eq(roomMembers.roomId, roomId),
          eq(roomMembers.userId, userId),
          isNull(roomMembers.deletedAt),
        ),
      )
      .limit(1);

    return membership !== undefined;
  }

  async findActiveComments(pinId: string, offset: number, limit: number) {
    // 작성 시점 스냅샷을 쓰는 조건. 스냅샷 존재 여부는 author_nickname으로 판정한다 — 아바타는
    // 작성 당시 "없음"일 수 있어 NULL 자체가 유효한 스냅샷이라 존재 표시로 쓸 수 없다.
    // 탈퇴한 작성자는 스냅샷 대신 현재 프로필(탈퇴 시 "탈퇴한 사용자"로 바뀐 값)을 보여 준다.
    // 방만 나간 작성자는 탈퇴하지 않았으므로 스냅샷을 그대로 쓴다.
    const useSnapshot = sql`(${users.deletedAt} is null and ${pinComments.authorNickname} is not null)`;
    return this.db
      .select({
        id: pinComments.id,
        content: pinComments.content,
        createdAt: pinComments.createdAt,
        authorId: users.id,
        // 마이그레이션 이전 행(스냅샷 없음)은 현재 프로필로 폴백한다.
        authorNickname:
          sql<string>`case when ${useSnapshot} then ${pinComments.authorNickname} else ${users.nickname} end`.as(
            "author_nickname",
          ),
        authorAvatar:
          sql<UserAvatar | null>`case when ${useSnapshot} then ${pinComments.authorAvatar} else ${users.avatar} end`.as(
            "author_avatar",
          ),
      })
      .from(pinComments)
      .innerJoin(users, eq(pinComments.createdBy, users.id))
      .where(and(eq(pinComments.pinId, pinId), isNull(pinComments.deletedAt)))
      .orderBy(desc(pinComments.createdAt), desc(pinComments.id))
      .offset(offset)
      .limit(limit);
  }

  async create(
    pinId: string,
    createdBy: string,
    content: string,
    author: { nickname: string; avatar: UserAvatar | null },
  ) {
    return await this.db.transaction(async (tx) => {
      if (!(await lockMemberPin(tx, createdBy, pinId))) return undefined;

      const [comment] = await tx
        .insert(pinComments)
        .values({
          pinId,
          createdBy,
          content,
          authorNickname: author.nickname,
          authorAvatar: author.avatar,
        })
        .returning({
          id: pinComments.id,
          content: pinComments.content,
          createdAt: pinComments.createdAt,
        });

      return comment;
    });
  }

  async findActiveComment(pinId: string, commentId: string) {
    const [comment] = await this.db
      .select({ id: pinComments.id, createdBy: pinComments.createdBy })
      .from(pinComments)
      .where(
        and(
          eq(pinComments.id, commentId),
          eq(pinComments.pinId, pinId),
          isNull(pinComments.deletedAt),
        ),
      )
      .limit(1);

    return comment;
  }

  async softDelete(
    pinId: string,
    commentId: string,
    userId: string,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await lockMemberPin(tx, userId, pinId))) return false;
      const [deleted] = await tx
        .update(pinComments)
        .set({ deletedAt: new Date() })
        .where(
          and(
            eq(pinComments.id, commentId),
            eq(pinComments.pinId, pinId),
            eq(pinComments.createdBy, userId),
            isNull(pinComments.deletedAt),
          ),
        )
        .returning({ id: pinComments.id });

      return deleted !== undefined;
    });
  }
}
