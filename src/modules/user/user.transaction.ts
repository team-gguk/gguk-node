import { HttpStatus } from "@nestjs/common";
import { eq } from "drizzle-orm";
import { AppException } from "../../common/exceptions/app.exception";
import type { DatabaseTransaction } from "../../infrastructures/db/database.service";
import { users } from "./user.schema";

async function lockUser(tx: DatabaseTransaction, userId: string) {
  const [user] = await tx
    .select({
      id: users.id,
      deletedAt: users.deletedAt,
      mergedIntoId: users.mergedIntoId,
    })
    .from(users)
    .where(eq(users.id, userId))
    .for("share");
  return user;
}

/** 계정 변경과 같은 순서로 사용자부터 확인하고 쓰기가 끝날 때까지 행을 유지한다. */
export async function lockActiveUser(tx: DatabaseTransaction, userId: string) {
  const user = await lockUser(tx, userId);
  if (!user || user.deletedAt) {
    throw new AppException(
      "USER_NOT_REGISTERED",
      "등록되지 않은 유저입니다.",
      HttpStatus.UNAUTHORIZED,
    );
  }
}

/** 대기 중인 작업만 명시적인 이관 대상을 따라간다. 탈퇴 후 같은 UID로 재가입한 사용자는 이어받지 않는다. */
export async function resolveTaskUserId(
  tx: DatabaseTransaction,
  userId: string,
) {
  const user = await lockUser(tx, userId);
  if (!user?.deletedAt) return user?.id;
  if (!user.mergedIntoId) return;
  const member = await lockUser(tx, user.mergedIntoId);
  return member && !member.deletedAt ? member.id : undefined;
}
