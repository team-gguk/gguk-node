import { HttpStatus } from "@nestjs/common";
import { AppException } from "../../common/exceptions/app.exception";
import type { RequestUser } from "../../common/guards/current-user.guard";
import type { RoomType } from "./room.schema";

export type RoomUser = Pick<RequestUser, "id" | "canUseSharedRooms">;

/** 기존 멤버십과 별개로 공동방 이용에 필요한 로그인 여부를 확인한다. */
export function assertRoomAccess(user: RoomUser, type: RoomType): void {
  if (!user.canUseSharedRooms && type !== "personal") {
    throw new AppException(
      "SOCIAL_LOGIN_REQUIRED",
      "공동방을 이용하려면 소셜 로그인이 필요합니다.",
      HttpStatus.FORBIDDEN,
    );
  }
}
