import { Injectable } from "@nestjs/common";
import {
  and,
  desc,
  eq,
  exists,
  inArray,
  isNull,
  lte,
  max,
  ne,
  sql,
} from "drizzle-orm";
import { BaseRepository } from "../../infrastructures/db/base.repository";
import { pins } from "../pin/pin.schema";
import { pinComments } from "../pin/pin-comment.schema";
import { users } from "../user/user.schema";
import { lockActiveUser } from "../user/user.transaction";
import { rooms } from "./room.schema";
import { lockActiveRoom } from "./room.transaction";
import type {
  CreateSharedRoomInput,
  MemberWithRoomRow,
  RoomForUserRow,
  RoomPinImageRow,
  RoomPlacePinRow,
  RoomRow,
  RoomWithCountsRow,
  UpdateRoomInput,
} from "./room.type";
import type { RoomUser } from "./room-access";
import { roomMembers } from "./room-member.schema";

/**
 * 방 응답에 노출하는 컬럼 집합. drizzle은 entity 클래스 없이 테이블
 * 정의가 곧 스키마라, 내부 컬럼(deleted_at 등)이 응답에 새지 않도록
 * select 대상 컬럼을 상수로 고정한다.
 */
const ROOM_COLUMNS = {
  id: rooms.id,
  type: rooms.type,
  name: rooms.name,
  description: rooms.description,
  color: rooms.color,
  ownerId: rooms.ownerId,
  createdAt: rooms.createdAt,
};

@Injectable()
export class RoomRepository extends BaseRepository {
  /** 방별 활성 핀 수 — 상관 서브쿼리로 목록/상세 조회에 함께 내린다. */
  private get pinCount() {
    return this.db.$count(
      pins,
      and(eq(pins.roomId, rooms.id), isNull(pins.deletedAt)),
    );
  }

  /** 방별 활성 멤버 수 — 상관 서브쿼리. */
  private get memberCount() {
    return this.db.$count(
      roomMembers,
      and(eq(roomMembers.roomId, rooms.id), isNull(roomMembers.deletedAt)),
    );
  }

  /**
   * 방별 마지막 저장 시각 — 활성 핀 중 최신 createdAt. 핀이 없으면 NULL이다.
   * 방 리스트 "최근 저장 순" 정렬의 원천 (QA 스펙 room-list FR-005/TS-007).
   */
  private get lastSavedAt() {
    const latestPin = this.db
      .select({ value: max(pins.createdAt) })
      .from(pins)
      .where(and(eq(pins.roomId, rooms.id), isNull(pins.deletedAt)));
    // raw SQL 스칼라 서브쿼리라 드라이버가 timestamptz를 문자열("YYYY-MM-DD HH:mm:ss+TZ")로
    // 돌려준다 — drizzle의 컬럼 타입 파싱을 타지 않으므로 여기서 Date로 변환한다.
    return sql<Date | null>`${latestPin}`
      .mapWith((value: string | Date | null) =>
        value === null || value instanceof Date ? value : new Date(value),
      )
      .as("last_saved_at");
  }

  /**
   * 방별 활성 코멘트 수 — 방에 속한 활성 핀들의 활성 코멘트 합산.
   * 방 리스트 "코멘트 순" 정렬의 원천 (QA 스펙 room-list FR-005/TS-007).
   */
  private get commentCount() {
    return this.db.$count(
      pinComments,
      and(
        isNull(pinComments.deletedAt),
        exists(
          this.db
            .select({ one: sql`1` })
            .from(pins)
            .where(
              and(
                eq(pins.id, pinComments.pinId),
                eq(pins.roomId, rooms.id),
                isNull(pins.deletedAt),
              ),
            ),
        ),
      ),
    );
  }

  /** 공동방 + 생성자 멤버십을 한 트랜잭션으로 생성한다. */
  async createSharedRoom(
    ownerId: string,
    input: CreateSharedRoomInput,
  ): Promise<RoomRow> {
    return await this.db.transaction(async (tx) => {
      await lockActiveUser(tx, ownerId);
      const [room] = await tx
        .insert(rooms)
        .values({
          ownerId,
          type: "shared",
          name: input.name,
          description: input.description,
          color: input.color,
        })
        .returning(ROOM_COLUMNS);
      if (!room) {
        throw new Error("방 생성에 실패했습니다.");
      }

      await tx.insert(roomMembers).values({ roomId: room.id, userId: ownerId });
      return room;
    });
  }

  async findActiveById(roomId: string): Promise<RoomRow | undefined> {
    const [room] = await this.db
      .select(ROOM_COLUMNS)
      .from(rooms)
      .where(and(eq(rooms.id, roomId), isNull(rooms.deletedAt)))
      .limit(1);
    return room;
  }

  /**
   * 요청 유저의 활성 멤버십 존재 여부 — 본 쿼리에 흡수하는 exists 서브쿼리.
   * raw sql 템플릿은 컬럼을 비정규화로 렌더링해 상관 참조가 깨지므로 쿼리 빌더로 만든다.
   */
  private memberSubquery(userId: string) {
    return this.db
      .select({ one: sql`1` })
      .from(roomMembers)
      .where(
        and(
          eq(roomMembers.roomId, rooms.id),
          eq(roomMembers.userId, userId),
          isNull(roomMembers.deletedAt),
        ),
      );
  }

  private isMemberOf(userId: string) {
    return sql<boolean>`${exists(this.memberSubquery(userId))}`;
  }

  /**
   * 활성 멤버인 방의 타입을 조회한다. 방이 없거나 멤버가 아니면 undefined다.
   */
  async findMemberRoomType(roomId: string, userId: string) {
    const [membership] = await this.db
      .select({ type: rooms.type })
      .from(roomMembers)
      .innerJoin(
        rooms,
        and(eq(roomMembers.roomId, rooms.id), isNull(rooms.deletedAt)),
      )
      .where(
        and(
          eq(roomMembers.roomId, roomId),
          eq(roomMembers.userId, userId),
          isNull(roomMembers.deletedAt),
        ),
      )
      .limit(1);
    return membership?.type;
  }

  /** 방 상세/나가기 — 핀 수·멤버 수·요청 유저 멤버십까지 한 쿼리로 조회한다. */
  async findActiveByIdForUser(
    roomId: string,
    userId: string,
  ): Promise<RoomForUserRow | undefined> {
    const [room] = await this.db
      .select({
        ...ROOM_COLUMNS,
        pinCount: this.pinCount,
        memberCount: this.memberCount,
        lastSavedAt: this.lastSavedAt,
        commentCount: this.commentCount,
        isMember: this.isMemberOf(userId),
      })
      .from(rooms)
      .where(and(eq(rooms.id, roomId), isNull(rooms.deletedAt)))
      .limit(1);
    return room;
  }

  /**
   * 유저가 속한 활성 방 목록 — 핀 수·멤버 수·정렬용 메타를 서브쿼리로 함께 조회한다.
   * 정렬은 기획 미확정이라 생성 역순 잠정.
   */
  async listJoinedRoomsWithCounts(
    user: RoomUser,
  ): Promise<RoomWithCountsRow[]> {
    return await this.db
      .select({
        ...ROOM_COLUMNS,
        pinCount: this.pinCount,
        memberCount: this.memberCount,
        lastSavedAt: this.lastSavedAt,
        commentCount: this.commentCount,
      })
      .from(roomMembers)
      .innerJoin(
        rooms,
        and(eq(roomMembers.roomId, rooms.id), isNull(rooms.deletedAt)),
      )
      .where(
        and(
          eq(roomMembers.userId, user.id),
          isNull(roomMembers.deletedAt),
          user.canUseSharedRooms ? undefined : eq(rooms.type, "personal"),
        ),
      )
      .orderBy(desc(rooms.createdAt));
  }

  /**
   * 방별 최근 핀의 대표 이미지(pins.images[0]) — 방 목록 썸네일용.
   * 대표 이미지가 있는 핀만 방마다 최신순 최대 limitPerRoom개로 자른다.
   */
  async listRecentPinImages(
    roomIds: string[],
    limitPerRoom: number,
  ): Promise<RoomPinImageRow[]> {
    const ranked = this.db
      .select({
        roomId: pins.roomId,
        imageUrl: sql<string>`${pins.images} ->> 0`.as("image_url"),
        rank: sql<number>`row_number() over (partition by "pins"."room_id" order by "pins"."created_at" desc, "pins"."id" desc)`.as(
          "rank",
        ),
      })
      .from(pins)
      .where(
        and(
          inArray(pins.roomId, roomIds),
          isNull(pins.deletedAt),
          sql`${pins.images} ->> 0 is not null`,
        ),
      )
      .as("ranked");

    return await this.db
      .select({ roomId: ranked.roomId, imageUrl: ranked.imageUrl })
      .from(ranked)
      .where(lte(ranked.rank, limitPerRoom))
      .orderBy(ranked.roomId, ranked.rank);
  }

  /** 지정 장소와 일치하는 방의 활성 핀 행 — "다른 방에 공유" 화면용. */
  async findRoomPinsHavingPlace(
    roomIds: string[],
    placeId: string,
  ): Promise<RoomPlacePinRow[]> {
    return await this.db
      .select({ roomId: pins.roomId, pinId: pins.id })
      .from(pins)
      .where(
        and(
          inArray(pins.roomId, roomIds),
          eq(pins.placeId, placeId),
          isNull(pins.deletedAt),
        ),
      );
  }

  /**
   * 방 멤버 목록 — 방장 여부(isOwner)까지 SQL에서 판별해 응답 형태로 내린다.
   * 정렬: 최근에 장소를 저장한 멤버 우선(기획 — 아바타 배치 기준), 핀 없는
   * 멤버는 가입순으로 뒤에 온다.
   */
  async listMembersWithRole(roomIds: string[]): Promise<MemberWithRoomRow[]> {
    // 멤버별 마지막 핀 저장 시점 — 상관 스칼라 서브쿼리(쿼리 빌더로 만들어야
    // 상관 참조가 정규화 렌더링된다).
    const lastPinnedAt = this.db
      .select({ value: max(pins.createdAt) })
      .from(pins)
      .where(
        and(
          eq(pins.roomId, roomMembers.roomId),
          eq(pins.createdBy, roomMembers.userId),
          isNull(pins.deletedAt),
        ),
      );

    return await this.db
      .select({
        roomId: roomMembers.roomId,
        roomType: rooms.type,
        userId: roomMembers.userId,
        nickname: users.nickname,
        avatar: users.avatar,
        isOwner: sql<boolean>`${roomMembers.userId} = ${rooms.ownerId}`,
        joinedAt: roomMembers.joinedAt,
      })
      .from(roomMembers)
      .innerJoin(users, eq(roomMembers.userId, users.id))
      .innerJoin(rooms, eq(roomMembers.roomId, rooms.id))
      .where(
        and(
          inArray(roomMembers.roomId, roomIds),
          isNull(roomMembers.deletedAt),
        ),
      )
      .orderBy(sql`${lastPinnedAt} desc nulls last`, roomMembers.joinedAt);
  }

  async updateActiveById(
    roomId: string,
    ownerId: string,
    patch: UpdateRoomInput,
  ): Promise<RoomRow | undefined> {
    const [room] = await this.db
      .update(rooms)
      .set(patch)
      .where(
        and(
          eq(rooms.id, roomId),
          eq(rooms.ownerId, ownerId),
          isNull(rooms.deletedAt),
        ),
      )
      .returning(ROOM_COLUMNS);
    return room;
  }

  /** 탈퇴로 방장이 바뀌거나 위임 대상이 나갔을 수 있어 같은 방의 변경을 직렬화한다. */
  async transferOwnerToMember(
    roomId: string,
    ownerId: string,
    nextOwnerId: string,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const room = await lockActiveRoom(tx, roomId);
      if (room?.ownerId !== ownerId) return false;

      const updated = await tx
        .update(rooms)
        .set({ ownerId: nextOwnerId })
        .where(
          and(eq(rooms.id, roomId), exists(this.memberSubquery(nextOwnerId))),
        )
        .returning({ id: rooms.id });
      return updated.length > 0;
    });
  }

  /** 나가기 직전 회원 탈퇴로 방장을 넘겨받았을 수 있어, room lock을 잡고 다시 판정한다. */
  async leaveSharedRoom(
    roomId: string,
    userId: string,
    at: Date,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const room = await lockActiveRoom(tx, roomId);
      if (!room) return true;
      const isOwner = room.ownerId === userId;
      if (isOwner) {
        const [other] = await tx
          .select({ id: roomMembers.id })
          .from(roomMembers)
          .where(
            and(
              eq(roomMembers.roomId, roomId),
              ne(roomMembers.userId, userId),
              isNull(roomMembers.deletedAt),
            ),
          )
          .limit(1);
        if (other) return false;
      }
      await tx
        .update(roomMembers)
        .set({ deletedAt: at })
        .where(
          and(
            eq(roomMembers.roomId, roomId),
            eq(roomMembers.userId, userId),
            isNull(roomMembers.deletedAt),
          ),
        );
      if (isOwner) {
        await tx
          .update(rooms)
          .set({ deletedAt: at })
          .where(eq(rooms.id, roomId));
      }
      return true;
    });
  }
}
