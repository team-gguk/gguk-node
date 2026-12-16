import { HttpStatus } from "@nestjs/common";
import { AppException } from "../../common/exceptions/app.exception";
import type { RequestUser } from "../../common/guards/current-user.guard";
import type { RoomType } from "./room.schema";

export type RoomUser = Pick<RequestUser, "id" | "canUseSharedRooms">;

/** 방 목록에는 기존 멤버십을 표시하되 공동방의 내용을 열 때는 로그인이 필요하다. */
export function canAccessRoom(user: RoomUser, type: RoomType): boolean {
  return type === "personal" || user.canUseSharedRooms;
}

export function assertRoomAccess(user: RoomUser, type: RoomType): void {
  if (!canAccessRoom(user, type)) {
    throw new AppException(
      "SOCIAL_LOGIN_REQUIRED",
      "공동방을 이용하려면 소셜 로그인이 필요합니다.",
      HttpStatus.FORBIDDEN,
    );
  }
}
