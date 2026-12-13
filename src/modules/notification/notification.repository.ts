import { Injectable } from "@nestjs/common";
import { and, desc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { BaseRepository } from "../../infrastructures/db/base.repository";
import type { DatabaseTransaction } from "../../infrastructures/db/database.service";
import { authSessions } from "../account/auth-session.schema";
import { pins } from "../pin/pin.schema";
import { pinComments } from "../pin/pin-comment.schema";
import { places } from "../place/place.schema";
import { rooms } from "../room/room.schema";
import { roomMembers } from "../room/room-member.schema";
import { users } from "../user/user.schema";
import { resolveTaskUserId } from "../user/user.transaction";
import {
  type NotificationPayload,
  type NotificationType,
  notifications,
} from "./notification.schema";
import type { NotificationItemResponse } from "./notification.type";

export type TopCommentedPlace = {
  userId: string;
  placeId: string;
  pinId: string;
  placeName: string;
  thumbnailUrl: string | null;
};

export type RecordNotificationInput = {
  recipientId: string;
  type: NotificationType;
  typeLabel: string;
  targetName: string;
  thumbnailUrl?: string;
  payload?: NotificationPayload;
  key?: string;
};

@Injectable()
export class NotificationRepository extends BaseRepository {
  async record(input: RecordNotificationInput) {
    return this.db.transaction(async (tx) => {
      const recipientId = await resolveTaskUserId(tx, input.recipientId);
      if (!recipientId) return null;
      const payload =
        input.payload &&
        "pinId" in input.payload &&
        recipientId !== input.recipientId
          ? await this.remapPin(
              tx,
              input.payload,
              input.recipientId,
              recipientId,
            )
          : input.payload;
      const [row] = await tx
        .insert(notifications)
        .values({ ...input, recipientId, payload })
        .onConflictDoNothing({
          target: [notifications.recipientId, notifications.key],
          where: and(
            isNotNull(notifications.key),
            isNull(notifications.deletedAt),
          ),
        })
        .returning({
          id: notifications.id,
          recipientId: notifications.recipientId,
          payload: notifications.payload,
        });

      return row ?? null;
    });
  }

  /** 핀 저장과 알림 기록 사이에 개인방 중복 핀이 합쳐졌으면 회원 핀으로 연결한다. */
  private async remapPin(
    tx: DatabaseTransaction,
    payload: { pinId: string; placeId: string },
    guestId: string,
    memberId: string,
  ) {
    const [previous] = await tx
      .select({ id: pins.id })
      .from(pins)
      .innerJoin(rooms, eq(rooms.id, pins.roomId))
      .where(
        and(
          eq(pins.id, payload.pinId),
          eq(pins.placeId, payload.placeId),
          isNotNull(pins.deletedAt),
          eq(rooms.ownerId, guestId),
          eq(rooms.type, "personal"),
          isNotNull(rooms.deletedAt),
        ),
      );
    if (!previous) return payload;
    const [current] = await tx
      .select({ pinId: pins.id, placeId: pins.placeId })
      .from(pins)
      .innerJoin(rooms, eq(rooms.id, pins.roomId))
      .where(
        and(
          eq(rooms.ownerId, memberId),
          eq(rooms.type, "personal"),
          isNull(rooms.deletedAt),
          eq(pins.placeId, payload.placeId),
          isNull(pins.deletedAt),
        ),
      );
    return current ?? payload;
  }

  async findTopCommentedPlacePerUser(): Promise<TopCommentedPlace[]> {
    const ranked = this.db
      .select({
        userId: roomMembers.userId,
        placeId: places.id,
        placeName: places.name,
        // 그 장소 핀들의 대표 이미지 중 최빈값. mode()가 NULL을 무시하므로
        // 알림이 가리키는 핀(pinId)에 사진이 없으면 같은 장소 다른 핀의
        // 사진이 뽑힐 수 있다 — 빈 썸네일보다 그 장소의 사진을 우선한다.
        thumbnailUrl: sql<
          string | null
        >`mode() within group (order by ${pins.images} ->> 0)`.as(
          "thumbnail_url",
        ),
        // 조인 행이 핀×코멘트라 최빈 핀이 곧 코멘트가 가장 많은 핀이다.
        pinId: sql<string>`mode() within group (order by ${pins.id})`.as(
          "pin_id",
        ),
        rank: sql<number>`row_number() over (partition by "room_members"."user_id" order by count(${pinComments.id}) desc, "places"."id")`.as(
          "rank",
        ),
      })
      .from(roomMembers)
      .innerJoin(
        users,
        and(eq(users.id, roomMembers.userId), isNull(users.deletedAt)),
      )
      .innerJoin(
        pins,
        and(eq(pins.roomId, roomMembers.roomId), isNull(pins.deletedAt)),
      )
      .innerJoin(
        places,
        and(eq(places.id, pins.placeId), isNull(places.deletedAt)),
      )
      .innerJoin(
        pinComments,
        and(eq(pinComments.pinId, pins.id), isNull(pinComments.deletedAt)),
      )
      .where(
        and(
          isNull(roomMembers.deletedAt),
          sql`not exists (
            select 1 from ${notifications} n
            where n.recipient_id = ${roomMembers.userId}
              and n.type = 'TOP_COMMENTED_PLACE'
              and n.payload->>'placeId' = ${places.id}::text
              and n.deleted_at is null
              and (n.created_at at time zone 'Asia/Seoul')::date
                  > (now() at time zone 'Asia/Seoul')::date - 5
          )`,
        ),
      )
      .groupBy(roomMembers.userId, places.id)
      .as("ranked");

    return this.db
      .select({
        userId: ranked.userId,
        placeId: ranked.placeId,
        pinId: ranked.pinId,
        placeName: ranked.placeName,
        thumbnailUrl: ranked.thumbnailUrl,
      })
      .from(ranked)
      .where(eq(ranked.rank, 1));
  }

  /** 만료된 세션을 뺀 모든 기기의 토큰을 중복 없이 돌려준다. */
  async findPushTokens(userId: string): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ token: authSessions.fcmToken })
      .from(users)
      .innerJoin(authSessions, eq(authSessions.authUid, users.authUid))
      .where(
        and(
          eq(users.id, userId),
          isNull(users.deletedAt),
          gt(authSessions.expiresAt, sql`now()`),
        ),
      );
    return rows.map((row) => row.token).filter((token) => token !== null);
  }

  async findPage(
    recipientId: string,
    { limit, offset }: { limit: number; offset: number },
  ): Promise<NotificationItemResponse[]> {
    return this.db
      .select({
        id: notifications.id,
        type: notifications.type,
        typeLabel: notifications.typeLabel,
        targetName: notifications.targetName,
        thumbnailUrl: notifications.thumbnailUrl,
        payload: notifications.payload,
        createdAt: notifications.createdAt,
      })
      .from(notifications)
      .where(
        and(
          eq(notifications.recipientId, recipientId),
          isNull(notifications.deletedAt),
        ),
      )
      .orderBy(desc(notifications.createdAt), desc(notifications.id))
      .limit(limit)
      .offset(offset);
  }
}
