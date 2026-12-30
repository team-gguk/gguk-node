import { Injectable } from "@nestjs/common";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNull,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { BaseRepository } from "../../infrastructures/db/base.repository";
import { places } from "../place/place.schema";
import { distanceToPlace } from "../place/place.sql";
import { type RoomType, rooms } from "../room/room.schema";
import { lockMemberRooms } from "../room/room.transaction";
import type { RoomUser } from "../room/room-access";
import { roomMembers } from "../room/room-member.schema";
import { sources } from "../source/source.schema";
import { users } from "../user/user.schema";
import { lockActiveUser } from "../user/user.transaction";
import { pins } from "./pin.schema";
import { activeCommentCount, stalenessOfPin } from "./pin.sql";
import { lockMemberPin } from "./pin.transaction";
import type {
  PinForUserRow,
  PinJoinRow,
  PinListCriteria,
  PinListSort,
  TargetRoomRow,
} from "./pin.type";
import { pinAccesses } from "./pin-access.schema";
import { pinComments } from "./pin-comment.schema";

/**
 * 핀 응답에 노출하는 컬럼 집합. drizzle은 entity 클래스 없이 테이블
 * 정의가 곧 스키마라, 내부 컬럼이 응답에 새지 않도록 select 대상을 상수로 고정한다.
 */
const PIN_COLUMNS = {
  id: pins.id,
  roomId: pins.roomId,
  createdAt: pins.createdAt,
};

/** 핀을 저장한 멤버("누가 추가한 곳") 표시용 프로필 컬럼 집합. */
const PIN_AUTHOR_COLUMNS = {
  userId: users.id,
  nickname: users.nickname,
  avatar: users.avatar,
};

@Injectable()
export class PinRepository extends BaseRepository {
  /**
   * 핀 목록(장소·저장자 조인). 조회 범위·카테고리·정렬은 criteria가 정한다.
   * limit 미지정 시 전체를 반환한다.
   */
  async listForUser(
    user: RoomUser,
    criteria: PinListCriteria,
    range?: { limit: number; offset: number },
  ): Promise<PinJoinRow[]> {
    const query = this.db
      .select({
        ...PIN_COLUMNS,
        images: pins.images,
        place: places,
        author: PIN_AUTHOR_COLUMNS,
        commentCount: activeCommentCount().mapWith(Number).as("comment_count"),
        canDelete: sql<boolean>`${this.deletableBy(user.id)}`,
      })
      .from(pins)
      .innerJoin(
        places,
        and(eq(pins.placeId, places.id), isNull(places.deletedAt)),
      )
      .leftJoin(users, eq(pins.createdBy, users.id))
      .where(
        and(
          criteria.scope.type === "room"
            ? eq(pins.roomId, criteria.scope.roomId)
            : exists(
                this.memberOfPinRoomSubquery(user.id, !user.canUseSharedRooms),
              ),
          isNull(pins.deletedAt),
          criteria.categoryGroup
            ? eq(places.categoryGroup, criteria.categoryGroup)
            : undefined,
        ),
      )
      .orderBy(...this.orderBy(criteria.sort, user.id));

    if (!range) {
      return await query;
    }
    return await query.limit(range.limit).offset(range.offset);
  }

  /** id를 마지막 정렬 키로 둬서 동점에도 순서가 흔들리지 않게 한다. */
  private orderBy(sort: PinListSort, userId: string) {
    switch (sort.type) {
      case "ggukPick":
        // 오래 안 본 순.
        return [asc(stalenessOfPin(userId)), asc(pins.id)];
      case "distance":
        return [asc(distanceToPlace(sort.lat, sort.lng)), asc(pins.id)];
      case "commented":
        // SELECT에 계산한 comment_count alias를 재사용해 활성 댓글 집계를 한 번만 계산한다.
        return [
          desc(sql.identifier("comment_count")),
          desc(pins.createdAt),
          asc(pins.id),
        ];
      case "latest":
        return [desc(pins.createdAt), asc(pins.id)];
      default: {
        // 정렬 기준을 추가하고 여기 case를 빠뜨리면 타입 검사에서 걸린다.
        const exhaustive: never = sort;
        throw new Error(`알 수 없는 정렬 기준: ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  /** 핀 상세(장소·저장자·출처 조인) + 요청 유저 멤버십을 한 쿼리로 조회한다. */
  async findDetailForUser(
    pinId: string,
    userId: string,
  ): Promise<
    | (PinJoinRow & {
        sourceUrl: string | null;
        memberRoomType: RoomType | null;
      })
    | undefined
  > {
    const [row] = await this.db
      .select({
        ...PIN_COLUMNS,
        images: pins.images,
        place: places,
        author: PIN_AUTHOR_COLUMNS,
        commentCount: activeCommentCount().mapWith(Number).as("comment_count"),
        sourceUrl: sources.originalUrl,
        memberRoomType: sql<RoomType | null>`(${this.memberOfPinRoomSubquery(userId)})`,
        canDelete: sql<boolean>`${this.deletableBy(userId)}`,
      })
      .from(pins)
      .innerJoin(
        places,
        and(eq(pins.placeId, places.id), isNull(places.deletedAt)),
      )
      .leftJoin(users, eq(pins.createdBy, users.id))
      .leftJoin(
        sources,
        and(eq(pins.sourceId, sources.id), isNull(sources.deletedAt)),
      )
      .where(and(eq(pins.id, pinId), isNull(pins.deletedAt)))
      .limit(1);
    return row;
  }

  /**
   * 활성 멤버십은 방·유저별 하나다. 단건은 방 타입(비멤버는 null)을 받고,
   * 통합 목록은 접근 가능한 방만 페이지네이션 전에 EXISTS로 거른다.
   * userId에 pins.createdBy를 넘기면 "핀을 저장한 사람이 지금 그 방 멤버인가"를 본다.
   */
  private memberOfPinRoomSubquery(
    userId: string | typeof pins.createdBy,
    personalOnly = false,
  ) {
    return this.db
      .select({ type: rooms.type })
      .from(roomMembers)
      .innerJoin(
        rooms,
        and(eq(roomMembers.roomId, rooms.id), isNull(rooms.deletedAt)),
      )
      .where(
        and(
          eq(roomMembers.roomId, pins.roomId),
          personalOnly ? eq(rooms.type, "personal") : undefined,
          eq(roomMembers.userId, userId),
          isNull(roomMembers.deletedAt),
        ),
      );
  }

  /**
   * 핀 삭제 권한의 단일 기준. 등록자 본인이거나, 등록자가 지금 그 방의 활성 멤버가 아니면
   * (나감·탈퇴·createdBy null) 삭제할 수 있다. createdBy가 null이면 NOT EXISTS가 true라 결과는 항상 boolean이다.
   */
  private deletableBy(userId: string) {
    return or(
      eq(pins.createdBy, userId),
      notExists(this.memberOfPinRoomSubquery(pins.createdBy)),
    );
  }

  /** 핀 + 소속 방 멤버십을 한 쿼리로 조회한다 (복제·접근 기록용). */
  async findActiveByIdForUser(
    pinId: string,
    userId: string,
  ): Promise<PinForUserRow | undefined> {
    const [pin] = await this.db
      .select({
        id: pins.id,
        roomId: pins.roomId,
        placeId: pins.placeId,
        sourceId: pins.sourceId,
        images: pins.images,
        memberRoomType: sql<RoomType | null>`(${this.memberOfPinRoomSubquery(userId)})`,
        canDelete: sql<boolean>`${this.deletableBy(userId)}`,
      })
      .from(pins)
      .where(and(eq(pins.id, pinId), isNull(pins.deletedAt)))
      .limit(1);
    return pin;
  }

  /** 복제 대상 방들의 활성 여부 + 요청 유저 멤버십을 한 쿼리로 판정한다. */
  async listTargetRoomsWithMembership(
    roomIds: string[],
    userId: string,
  ): Promise<TargetRoomRow[]> {
    return await this.db
      .select({
        roomId: rooms.id,
        type: rooms.type,
        isMember: sql<boolean>`${exists(
          this.db
            .select({ one: sql`1` })
            .from(roomMembers)
            .where(
              and(
                eq(roomMembers.roomId, rooms.id),
                eq(roomMembers.userId, userId),
                isNull(roomMembers.deletedAt),
              ),
            ),
        )}`,
      })
      .from(rooms)
      .where(and(inArray(rooms.id, roomIds), isNull(rooms.deletedAt)));
  }

  /** 대상 방들 중 지정 장소가 이미 저장된 방이 있는지. */
  async existsPlaceInRooms(
    roomIds: string[],
    placeId: string,
  ): Promise<boolean> {
    const rows = await this.db
      .select({ roomId: pins.roomId })
      .from(pins)
      .where(
        and(
          inArray(pins.roomId, roomIds),
          eq(pins.placeId, placeId),
          isNull(pins.deletedAt),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  async duplicateToRooms(
    userId: string,
    source: PinForUserRow,
    roomIds: string[],
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await lockActiveUser(tx, userId);
      const required = [...new Set([source.roomId, ...roomIds])];
      const active = await lockMemberRooms(tx, userId, required);
      if (active.length !== required.length) return false;

      const [pin] = await tx
        .select({
          placeId: pins.placeId,
          sourceId: pins.sourceId,
          images: pins.images,
        })
        .from(pins)
        .where(
          and(
            eq(pins.id, source.id),
            eq(pins.roomId, source.roomId),
            isNull(pins.deletedAt),
          ),
        )
        .for("share");
      if (!pin) return false;
      // 원본과 같은 게시물이므로 GCS 객체는 그대로 두고 URL 배열만 복사한다.
      await tx.insert(pins).values(
        roomIds.map((roomId) => ({
          ...pin,
          roomId,
          createdBy: userId,
        })),
      );
      return true;
    });
  }

  /** 접근 로그 추가(append-only). */
  async insertAccess(pinId: string, userId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (!(await lockMemberPin(tx, userId, pinId))) return false;
      await tx.insert(pinAccesses).values({ pinId, userId });
      return true;
    });
  }

  /**
   * 핀과 그 핀에 달린 코멘트를 한 트랜잭션으로 soft delete한다.
   * 핀을 먼저 갱신해 행 독점 잠금을 걸어 동시 코멘트 작성을 차단하고,
   * 핀에 달린 코멘트를 일괄 soft delete한다.
   * 성공 시 true, 이미 삭제되었거나 없으면 false를 반환한다.
   */
  async softDelete(pinId: string, userId: string): Promise<boolean> {
    return await this.db.transaction(async (tx) => {
      await lockActiveUser(tx, userId);
      const [deleted] = await tx
        .update(pins)
        .set({ deletedAt: new Date() })
        .where(
          and(
            eq(pins.id, pinId),
            isNull(pins.deletedAt),
            exists(this.memberOfPinRoomSubquery(userId)),
            this.deletableBy(userId),
          ),
        )
        .returning({ id: pins.id });

      if (!deleted) {
        return false;
      }

      await tx
        .update(pinComments)
        .set({ deletedAt: new Date() })
        .where(
          and(eq(pinComments.pinId, pinId), isNull(pinComments.deletedAt)),
        );

      return true;
    });
  }
}
