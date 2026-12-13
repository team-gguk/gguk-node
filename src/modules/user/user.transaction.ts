import { HttpStatus } from "@nestjs/common";
import { eq } from "drizzle-orm";
import { AppException } from "../../common/exceptions/app.exception";
import type { DatabaseTransaction } from "../../infrastructures/db/database.service";
import { users } from "./user.schema";

async function lockUser(tx: DatabaseTransaction, userId: string) {
  const [user] = await tx
    .select({ id: users.id, deletedAt: users.deletedAt })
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

/** 응답 후에 실행되는 작업은 대상 계정이 탈퇴했으면 저장을 생략한다. */
export async function resolveTaskUserId(
  tx: DatabaseTransaction,
  userId: string,
) {
  const user = await lockUser(tx, userId);
  return user && !user.deletedAt ? user.id : undefined;
}
