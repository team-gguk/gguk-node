import { HttpStatus, Injectable } from "@nestjs/common";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { AppException } from "../../common/exceptions/app.exception";
import { invalidToken } from "../../infrastructures/auth/token-verifier";
import { BaseRepository } from "../../infrastructures/db/base.repository";
import type { VerifiedIdentity } from "../../infrastructures/social/social.type";
import { users } from "../user/user.schema";
import type { IdentityProvider } from "./account.dto";
import { lockAccount } from "./account.transaction";
import type { SessionTransaction } from "./account.type";
import { authSessions } from "./auth-session.schema";
import { userIdentities } from "./user-identity.schema";

type RevokeApple = (refreshToken: string, clientId: string) => Promise<void>;

@Injectable()
export class IdentityRepository extends BaseRepository {
  private async lockRegisteredAccount(
    tx: SessionTransaction,
    authUid: string,
    sid: string,
  ) {
    await lockAccount(tx, authUid);
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.authUid, authUid), isNull(users.deletedAt)))
      .for("share");
    if (!user) {
      throw new AppException(
        "USER_NOT_REGISTERED",
        "등록되지 않은 유저입니다.",
        HttpStatus.UNAUTHORIZED,
      );
    }
    await this.ensureSession(authUid, sid, tx);
  }

  private async ensureSession(
    authUid: string,
    sid: string,
    tx?: SessionTransaction,
  ): Promise<void> {
    const query = (tx ?? this.db)
      .select({ id: authSessions.id })
      .from(authSessions)
      .where(
        and(
          eq(authSessions.id, sid),
          eq(authSessions.authUid, authUid),
          gt(authSessions.expiresAt, sql`now()`),
        ),
      );
    const [session] = await (tx ? query.for("share") : query);
    if (!session) throw invalidToken();
  }

  private async requireLinkedProviders(
    authUid: string,
    tx?: SessionTransaction,
  ) {
    const providers = await (tx ?? this.db)
      .select({ provider: userIdentities.provider })
      .from(userIdentities)
      .where(eq(userIdentities.authUid, authUid));
    if (providers.length === 0) {
      throw new AppException(
        "SOCIAL_LOGIN_REQUIRED",
        "첫 소셜 계정 연결은 소셜 로그인으로 진행해 주세요.",
        HttpStatus.FORBIDDEN,
      );
    }
    return providers;
  }

  async ensureCanLink(authUid: string, sid: string): Promise<void> {
    await this.ensureSession(authUid, sid);
    await this.requireLinkedProviders(authUid);
  }

  link(authUid: string, sid: string, identity: VerifiedIdentity) {
    return this.db.transaction(async (tx) => {
      await this.lockRegisteredAccount(tx, authUid, sid);
      // 소셜 토큰 검증 중에 계정 상태가 바뀔 수 있어 lock 안에서 다시 확인한다.
      const linked = await this.requireLinkedProviders(authUid, tx);
      if (linked.some(({ provider }) => provider === identity.provider)) {
        throw new AppException(
          "PROVIDER_ALREADY_LINKED",
          "이미 연결된 제공자입니다.",
          HttpStatus.CONFLICT,
        );
      }
      const [created] = await tx
        .insert(userIdentities)
        .values({
          authUid,
          provider: identity.provider,
          providerSub: identity.sub,
          ...(identity.provider === "apple" && {
            appleRefreshToken: identity.appleRefreshToken,
            appleClientId: identity.appleClientId,
          }),
        })
        .onConflictDoNothing({
          target: [userIdentities.provider, userIdentities.providerSub],
        })
        .returning({
          provider: userIdentities.provider,
          linkedAt: userIdentities.linkedAt,
        });
      if (!created) {
        throw new AppException(
          "IDENTITY_ALREADY_LINKED",
          "다른 계정에 연결된 로그인 수단입니다.",
          HttpStatus.CONFLICT,
        );
      }
      return created;
    });
  }

  unlink(
    authUid: string,
    sid: string,
    provider: IdentityProvider,
    revokeApple: RevokeApple,
  ): Promise<void> {
    return this.db.transaction(async (tx) => {
      await this.lockRegisteredAccount(tx, authUid, sid);
      // 재로그인이 Apple 자격정보를 갱신하는 동안 이전 토큰으로 폐기하지 않도록 행도 잠근다.
      const identities = await tx
        .select()
        .from(userIdentities)
        .where(eq(userIdentities.authUid, authUid))
        .orderBy(userIdentities.provider)
        .for("update");
      const target = identities.find(
        (identity) => identity.provider === provider,
      );
      if (!target) {
        throw new AppException(
          "IDENTITY_NOT_FOUND",
          "연결된 로그인 수단이 없습니다.",
          HttpStatus.NOT_FOUND,
        );
      }
      if (identities.length === 1) {
        throw new AppException(
          "LAST_IDENTITY",
          "마지막 로그인 수단은 해제할 수 없습니다.",
          HttpStatus.CONFLICT,
        );
      }
      if (provider === "apple") {
        if (!target.appleRefreshToken || !target.appleClientId) {
          throw new AppException(
            "PROVIDER_UNAVAILABLE",
            "Apple 연결을 폐기할 수 없습니다.",
            HttpStatus.BAD_GATEWAY,
          );
        }
        await revokeApple(target.appleRefreshToken, target.appleClientId);
      }
      await tx.delete(userIdentities).where(eq(userIdentities.id, target.id));
    });
  }
}
