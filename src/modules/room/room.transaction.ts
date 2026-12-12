import { HttpStatus } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { AppException } from "../../common/exceptions/app.exception";
import type { DatabaseService } from "../../infrastructures/db/database.service";
import { users } from "../user/user.schema";
import { rooms } from "./room.schema";

type Transaction = Parameters<
  Parameters<DatabaseService["db"]["transaction"]>[0]
>[0];

/** 인증 후 탈퇴했을 수 있다. 탈퇴와 같은 순서로 사용자부터 잠근다. */
export async function lockActiveUser(tx: Transaction, userId: string) {
  const [user] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .for("share");
  if (!user) {
    throw new AppException(
      "USER_NOT_REGISTERED",
      "등록되지 않은 유저입니다.",
      HttpStatus.UNAUTHORIZED,
    );
  }
}

/** 멤버십과 초대 변경은 방 단위로 직렬화한다. */
export async function lockActiveRoom(tx: Transaction, roomId: string) {
  const [room] = await tx
    .select({ ownerId: rooms.ownerId, type: rooms.type })
    .from(rooms)
    .where(and(eq(rooms.id, roomId), isNull(rooms.deletedAt)))
    .for("update");
  return room;
}
