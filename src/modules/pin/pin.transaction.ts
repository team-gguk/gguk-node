import { and, eq, isNull } from "drizzle-orm";
import type { DatabaseTransaction } from "../../infrastructures/db/database.service";
import { rooms } from "../room/room.schema";
import { roomMembers } from "../room/room-member.schema";
import { lockActiveUser } from "../user/user.transaction";
import { pins } from "./pin.schema";

/** 이관·탈퇴나 방 나가기와 겹친 코멘트·조회 기록은 저장 직전에 권한을 다시 확인한다. */
export async function lockMemberPin(
  tx: DatabaseTransaction,
  userId: string,
  pinId: string,
) {
  await lockActiveUser(tx, userId);
  const [pin] = await tx
    .select({ id: pins.id })
    .from(rooms)
    .innerJoin(roomMembers, eq(roomMembers.roomId, rooms.id))
    .innerJoin(pins, eq(pins.roomId, rooms.id))
    .where(
      and(
        eq(pins.id, pinId),
        eq(roomMembers.userId, userId),
        isNull(rooms.deletedAt),
        isNull(roomMembers.deletedAt),
        isNull(pins.deletedAt),
      ),
    )
    .for("share");
  return !!pin;
}
