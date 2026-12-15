import { and, eq, inArray, isNull } from "drizzle-orm";
import type { DatabaseTransaction } from "../../infrastructures/db/database.service";
import { rooms } from "./room.schema";
import { roomMembers } from "./room-member.schema";

/** 개인방·공동방에 핀을 저장하는 동안에는 멤버십 변경과 방 삭제를 기다리게 한다. */
export async function lockMemberRooms(
  tx: DatabaseTransaction,
  userId: string,
  roomIds: string[],
) {
  const active = await tx
    .select({ id: rooms.id })
    .from(rooms)
    .innerJoin(roomMembers, eq(roomMembers.roomId, rooms.id))
    .where(
      and(
        inArray(rooms.id, roomIds),
        isNull(rooms.deletedAt),
        eq(roomMembers.userId, userId),
        isNull(roomMembers.deletedAt),
      ),
    )
    .orderBy(rooms.id)
    .for("share");
  return active.map(({ id }) => id);
}

/** 멤버십과 초대 변경은 방 단위로 직렬화한다. */
export async function lockActiveRoom(tx: DatabaseTransaction, roomId: string) {
  const [room] = await tx
    .select({ ownerId: rooms.ownerId, type: rooms.type })
    .from(rooms)
    .where(and(eq(rooms.id, roomId), isNull(rooms.deletedAt)))
    .for("update");
  return room;
}
