import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { invitations } from "../invitation/invitation.schema";
import { notifications } from "../notification/notification.schema";
import { pins } from "../pin/pin.schema";
import { pinAccesses } from "../pin/pin-access.schema";
import { pinComments } from "../pin/pin-comment.schema";
import { rooms } from "../room/room.schema";
import { roomMembers } from "../room/room-member.schema";
import { users } from "../user/user.schema";
import type { LoginGuest, SessionTransaction } from "./account.type";
import { authSessions } from "./auth-session.schema";

/** 두 계정의 lock을 잡은 로그인 트랜잭션에서만 호출한다. */
export async function migrateGuestData(
  tx: SessionTransaction,
  guest: LoginGuest,
  ownerUid: string,
) {
  // 현재 세션의 FCM 토큰은 이어지는 SessionService.issue가 새 세션으로 넘긴다.
  await tx
    .delete(authSessions)
    .where(
      and(eq(authSessions.authUid, guest.uid), ne(authSessions.id, guest.sid)),
    );

  const profiles = await tx
    .select({ id: users.id, authUid: users.authUid })
    .from(users)
    .where(
      and(
        inArray(users.authUid, [guest.uid, ownerUid]),
        isNull(users.deletedAt),
      ),
    )
    .orderBy(users.id)
    // 방장 위임의 FK 검사(KEY SHARE)는 허용하고 프로필 변경과 핀 저장은 직렬화한다.
    .for("no key update");
  const from = profiles.find((user) => user.authUid === guest.uid);
  if (!from) return;
  const to = profiles.find((user) => user.authUid === ownerUid);
  if (!to) {
    // 프로필 등록 전에 다시 로그인한 회원은 게스트의 사용자 ID와 모든 참조를 이어 쓴다.
    await tx
      .update(users)
      .set({ authUid: ownerUid })
      .where(eq(users.id, from.id));
    return;
  }

  await migrateRooms(tx, from.id, to.id);
  await tx
    .update(pins)
    .set({ createdBy: to.id })
    .where(eq(pins.createdBy, from.id));
  await tx
    .update(pinComments)
    .set({ createdBy: to.id, updatedAt: sql`${pinComments.updatedAt}` })
    .where(eq(pinComments.createdBy, from.id));
  await tx
    .update(pinAccesses)
    .set({ userId: to.id })
    .where(eq(pinAccesses.userId, from.id));
  await migrateNotifications(tx, from.id, to.id);
  await tx
    .update(users)
    .set({
      deletedAt: new Date(),
      nickname: "이전한 사용자",
      avatar: null,
      mergedIntoId: to.id,
    })
    .where(eq(users.id, from.id));
}

async function migrateRooms(tx: SessionTransaction, from: string, to: string) {
  const joinedRooms = tx
    .select({ id: roomMembers.roomId })
    .from(roomMembers)
    .where(and(eq(roomMembers.userId, from), isNull(roomMembers.deletedAt)));
  const affected = await tx
    .select({ id: rooms.id, owner: rooms.ownerId, type: rooms.type })
    .from(rooms)
    .where(
      and(
        isNull(rooms.deletedAt),
        or(
          eq(rooms.ownerId, from),
          and(eq(rooms.ownerId, to), eq(rooms.type, "personal")),
          inArray(rooms.id, joinedRooms),
        ),
      ),
    )
    .orderBy(rooms.id)
    .for("update");
  const personal = affected.filter((room) => room.type === "personal");
  // 회원에게 개인방이 없는 기존 데이터는 게스트 개인방 자체를 넘긴다.
  const home =
    personal.find((room) => room.owner === to) ??
    personal.find((room) => room.owner === from);
  if (home) {
    for (const room of personal) {
      if (room.owner !== from || room.id === home.id) continue;
      await mergePersonalRoom(tx, room.id, home.id, from);
    }
  }

  await tx
    .update(rooms)
    .set({ ownerId: to })
    .where(and(eq(rooms.ownerId, from), isNull(rooms.deletedAt)));
  // 같은 공동방에서는 회원의 멤버십을 유지하고 게스트 멤버십만 종료한다.
  await tx.execute(sql`
    update ${roomMembers} as guest set deleted_at = now()
    from ${roomMembers} as member
    where guest.user_id = ${from} and member.user_id = ${to}
      and guest.room_id = member.room_id
      and guest.deleted_at is null and member.deleted_at is null
  `);
  await tx
    .update(roomMembers)
    .set({ userId: to })
    .where(and(eq(roomMembers.userId, from), isNull(roomMembers.deletedAt)));

  // 초대는 삭제된 행까지 (room_id, invited_by)가 유일하다. 충돌 시 회원의 링크를 우선한다.
  await tx.execute(sql`
    update ${invitations} as guest set deleted_at = now()
    from ${invitations} as member
    where guest.invited_by = ${from} and member.invited_by = ${to}
      and guest.room_id = member.room_id and guest.deleted_at is null
  `);
  await tx
    .update(invitations)
    .set({ invitedBy: to })
    .where(and(eq(invitations.invitedBy, from), isNull(invitations.deletedAt)));
}

async function mergePersonalRoom(
  tx: SessionTransaction,
  from: string,
  to: string,
  guestId: string,
) {
  // 같은 장소의 핀은 회원 핀 ID 하나로 모은다. 참조를 모두 옮긴 뒤 중복 핀만 숨긴다.
  await tx.execute(sql`
    with duplicates as (
      select guest.id as old_id, member.id as new_id, guest.images,
             guest.source_id, guest.last_accessed_at
      from ${pins} as guest join ${pins} as member on member.place_id = guest.place_id
      where guest.room_id = ${from} and member.room_id = ${to}
        and guest.deleted_at is null and member.deleted_at is null
      for update of guest, member
    ), comments as (
      update ${pinComments} c set pin_id = d.new_id
      from duplicates d where c.pin_id = d.old_id
    ), accesses as (
      update ${pinAccesses} a set pin_id = d.new_id
      from duplicates d where a.pin_id = d.old_id
    ), notices as (
      update ${notifications} n set payload = jsonb_set(n.payload, '{pinId}', to_jsonb(d.new_id))
      from duplicates d where n.recipient_id = ${guestId} and n.payload->>'pinId' = d.old_id::text
    ), merged as (
      update ${pins} p set
        source_id = coalesce(p.source_id, d.source_id),
        last_accessed_at = greatest(p.last_accessed_at, d.last_accessed_at),
        images = (
          select jsonb_agg(url order by first_seen) from (
            select url, min(position) as first_seen
            from jsonb_array_elements_text(coalesce(p.images, '[]') || coalesce(d.images, '[]'))
              with ordinality as image(url, position)
            group by url
          ) ordered_images
        )
      from duplicates d where p.id = d.new_id
    )
    update ${pins} p set deleted_at = now()
    from duplicates d where p.id = d.old_id
  `);
  await tx
    .update(pins)
    .set({ roomId: to })
    .where(and(eq(pins.roomId, from), isNull(pins.deletedAt)));
  await tx
    .update(roomMembers)
    .set({ deletedAt: new Date() })
    .where(and(eq(roomMembers.roomId, from), isNull(roomMembers.deletedAt)));
  await tx
    .update(rooms)
    .set({ deletedAt: new Date() })
    .where(eq(rooms.id, from));
}

async function migrateNotifications(
  tx: SessionTransaction,
  from: string,
  to: string,
) {
  // key가 있는 알림만 중복 제거한다. key가 없는 서로 다른 알림은 모두 보존한다.
  await tx.execute(sql`
    update ${notifications} as guest set deleted_at = now()
    from ${notifications} as member
    where guest.recipient_id = ${from} and member.recipient_id = ${to}
      and guest.key = member.key and guest.deleted_at is null and member.deleted_at is null
  `);
  await tx
    .update(notifications)
    .set({ recipientId: to })
    .where(eq(notifications.recipientId, from));
}
