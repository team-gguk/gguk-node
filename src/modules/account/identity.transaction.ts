import { HttpStatus } from "@nestjs/common";
import { eq } from "drizzle-orm";
import { AppException } from "../../common/exceptions/app.exception";
import type { SessionTransaction } from "./account.type";
import { userIdentities } from "./user-identity.schema";

export type RevokeApple = (
  refreshToken: string,
  clientId: string,
) => Promise<void>;

/** 재로그인에서 자격정보를 갱신하는 동안 이전 Apple 토큰을 폐기하지 않게 한다. */
export function lockIdentities(tx: SessionTransaction, authUid: string) {
  return tx
    .select()
    .from(userIdentities)
    .where(eq(userIdentities.authUid, authUid))
    .orderBy(userIdentities.provider)
    .for("update");
}

export async function revokeAppleIdentity(
  identity: typeof userIdentities.$inferSelect,
  revokeApple: RevokeApple,
) {
  if (!identity.appleRefreshToken || !identity.appleClientId) {
    throw new AppException(
      "PROVIDER_UNAVAILABLE",
      "Apple 연결을 폐기할 수 없습니다.",
      HttpStatus.BAD_GATEWAY,
    );
  }
  await revokeApple(identity.appleRefreshToken, identity.appleClientId);
}
