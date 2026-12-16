import { HttpStatus, Injectable } from "@nestjs/common";
import { AppException } from "../../common/exceptions/app.exception";
import {
  ROOM_THUMBNAIL_COUNT,
  SHARED_ROOM_DEFAULT_COLOR,
} from "./room.constant";
import type {
  CreateRoomRequest,
  ListRoomsQuery,
  TransferOwnerRequest,
  UpdateRoomRequest,
} from "./room.dto";
import { RoomRepository } from "./room.repository";
import type {
  MemberWithRoomRow,
  RoomDetailResponse,
  RoomForUserRow,
  RoomMemberResponse,
  RoomResponse,
  RoomRow,
  RoomSummaryResponse,
} from "./room.type";
import { assertRoomAccess, canAccessRoom, type RoomUser } from "./room-access";

@Injectable()
export class RoomService {
  constructor(private readonly roomRepository: RoomRepository) {}

  /** 공동방 생성. 생성자가 방장이 되고 본인 멤버십도 함께 등록된다. */
  async createRoom(
    user: RoomUser,
    input: CreateRoomRequest,
  ): Promise<RoomResponse> {
    assertRoomAccess(user, "shared");
    return await this.roomRepository.createSharedRoom(user.id, {
      name: input.name,
      description: input.description ?? null,
      // QA 스펙 FR-006/TS-007: 색상 미선택 시 회색 적용.
      color: input.color ?? SHARED_ROOM_DEFAULT_COLOR,
    });
  }

  /** 내가 속한 방 목록. 나간 방(멤버십 soft delete)은 제외한다. */
  async listRooms(
    user: RoomUser,
    query: ListRoomsQuery,
  ): Promise<RoomSummaryResponse[]> {
    const joinedRooms = await this.roomRepository.listJoinedRoomsWithCounts(
      user.id,
    );
    if (joinedRooms.length === 0) {
      return [];
    }
    const roomIds = joinedRooms.map((room) => room.id);

    // 게스트도 기존 공동방의 요약은 보지만 특정 장소의 저장 여부는 조회할 수 없다.
    let matchedPinsByRoom: Map<string, string> | undefined;
    if (query.showHasPlaceId) {
      const accessibleIds = joinedRooms
        .filter((room) => canAccessRoom(user, room.type))
        .map((room) => room.id);
      const matches = await this.roomRepository.findRoomPinsHavingPlace(
        accessibleIds,
        query.showHasPlaceId,
      );
      matchedPinsByRoom = new Map(
        matches.map((row) => [row.roomId, row.pinId]),
      );
    }

    const membersByRoom = query.showUsers
      ? Map.groupBy(
          await this.roomRepository.listMembersWithRole(roomIds),
          (member) => member.roomId,
        )
      : undefined;

    const pinImagesByRoom = Map.groupBy(
      await this.roomRepository.listRecentPinImages(
        roomIds,
        ROOM_THUMBNAIL_COUNT,
      ),
      (row) => row.roomId,
    );

    return joinedRooms.map((room) => {
      const pinImages = pinImagesByRoom.get(room.id);
      return {
        ...room,
        // 핀이 0개일 때만 방 대표 색상 키로 폴백한다(기획: 색+캐릭터 렌더링).
        // 핀은 있지만 대표 이미지가 전부 없는 방은 빈 목록.
        thumbnailList: pinImages?.length
          ? pinImages.map((image) => image.imageUrl)
          : room.pinCount === 0
            ? [room.color]
            : [],
        ...(matchedPinsByRoom &&
          canAccessRoom(user, room.type) && {
            hasPlace: matchedPinsByRoom.has(room.id),
            matchedPinId: matchedPinsByRoom.get(room.id) ?? null,
          }),
        ...(membersByRoom && {
          users: (membersByRoom.get(room.id) ?? []).map(toMemberResponse),
        }),
      };
    });
  }

  async getRoomDetail(
    user: RoomUser,
    roomId: string,
  ): Promise<RoomDetailResponse> {
    const { isMember, ...room } = await this.findActiveRoomForUser(
      roomId,
      user.id,
    );
    if (!isMember) {
      throw this.notRoomMember();
    }
    assertRoomAccess(user, room.type);
    return room;
  }

  /** 방 편집. 방장만 가능하며, 개인방은 편집 대상이 아니다(기획 확정). */
  async updateRoom(
    user: RoomUser,
    roomId: string,
    input: UpdateRoomRequest,
  ): Promise<RoomResponse> {
    const room = await this.findActiveRoom(roomId);
    assertRoomAccess(user, room.type);
    this.assertOwner(room, user.id);
    this.assertNotPersonal(room);

    const updated = await this.roomRepository.updateActiveById(
      roomId,
      user.id,
      {
        ...(input.name !== undefined && { name: input.name }),
        ...(input.description !== undefined && {
          description: input.description,
        }),
        ...(input.color !== undefined && { color: input.color }),
      },
    );
    if (!updated) {
      // 조회 직후 방장이 바뀌었거나 방이 닫힌 경우를 구분한다.
      this.assertOwner(await this.findActiveRoom(roomId), user.id);
      throw this.roomNotFound();
    }
    return updated;
  }

  /** 방장 위임. 방장이 방을 나가려면 먼저 이 API로 위임해야 한다. */
  async transferOwner(
    user: RoomUser,
    roomId: string,
    input: TransferOwnerRequest,
  ): Promise<void> {
    const room = await this.findActiveRoom(roomId);
    assertRoomAccess(user, room.type);
    this.assertOwner(room, user.id);
    this.assertNotPersonal(room);

    const transferred = await this.roomRepository.transferOwnerToMember(
      roomId,
      user.id,
      input.nextOwnerId,
    );
    if (!transferred) {
      throw new AppException(
        "INVALID_OWNER_TARGET",
        "위임 대상이 방의 활성 멤버가 아닙니다.",
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  /**
   * 방 나가기. 서버가 요청 유저 상태를 검증해 분기한다. (PR 리뷰 확정)
   * - 일반 멤버: 멤버십 soft delete
   * - 방장 + 다른 멤버 존재: 409 (위임 선행 필요)
   * - 방장 + 마지막 멤버: 나가기 + 방 soft delete
   */
  async leaveRoom(user: RoomUser, roomId: string): Promise<void> {
    const room = await this.findActiveRoomForUser(roomId, user.id);
    if (!room.isMember) {
      throw this.notRoomMember();
    }
    this.assertNotPersonal(room);
    assertRoomAccess(user, room.type);

    const left = await this.roomRepository.leaveSharedRoom(
      roomId,
      user.id,
      new Date(),
    );
    if (!left) {
      throw new AppException(
        "OWNER_TRANSFER_REQUIRED",
        "방장은 나가기 전에 다른 멤버에게 방장을 넘겨야 합니다.",
        HttpStatus.CONFLICT,
      );
    }
  }

  /** 방 멤버 목록. 방장 위임 대상 선택 모달용. */
  async listMembers(
    user: RoomUser,
    roomId: string,
  ): Promise<RoomMemberResponse[]> {
    const rows = await this.roomRepository.listMembersWithRole([roomId]);
    // 활성 방은 항상 멤버가 1명 이상이므로(마지막 멤버 나가기 = 방 삭제) 빈 결과는 방 없음이다
    if (rows.length === 0) {
      throw this.roomNotFound();
    }
    if (!rows.some((row) => row.userId === user.id)) {
      throw this.notRoomMember();
    }
    assertRoomAccess(user, rows[0].roomType);
    return rows.map(toMemberResponse);
  }

  private async findActiveRoom(roomId: string): Promise<RoomRow> {
    const room = await this.roomRepository.findActiveById(roomId);
    if (!room) {
      throw this.roomNotFound();
    }
    return room;
  }

  private roomNotFound(): AppException {
    return new AppException(
      "ROOM_NOT_FOUND",
      "방을 찾을 수 없습니다.",
      HttpStatus.NOT_FOUND,
    );
  }

  private async findActiveRoomForUser(
    roomId: string,
    userId: string,
  ): Promise<RoomForUserRow> {
    const room = await this.roomRepository.findActiveByIdForUser(
      roomId,
      userId,
    );
    if (!room) {
      throw this.roomNotFound();
    }
    return room;
  }

  private notRoomMember(): AppException {
    return new AppException(
      "NOT_ROOM_MEMBER",
      "방의 멤버가 아닙니다.",
      HttpStatus.FORBIDDEN,
    );
  }

  private assertOwner(room: RoomRow, userId: string): void {
    if (room.ownerId !== userId) {
      throw new AppException(
        "NOT_ROOM_OWNER",
        "방장만 할 수 있는 동작입니다.",
        HttpStatus.FORBIDDEN,
      );
    }
  }

  private assertNotPersonal(room: RoomRow): void {
    if (room.type === "personal") {
      throw new AppException(
        "PERSONAL_ROOM_NOT_ALLOWED",
        "개인방은 편집·나가기·위임 대상이 아닙니다.",
        HttpStatus.FORBIDDEN,
      );
    }
  }
}

/** 방별 그룹핑과 권한 확인용 필드는 멤버 응답에서 제외한다. */
function toMemberResponse({
  roomId: _roomId,
  roomType: _roomType,
  ...member
}: MemberWithRoomRow): RoomMemberResponse {
  return member;
}
