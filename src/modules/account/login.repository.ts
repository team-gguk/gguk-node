import { randomUUID } from "node:crypto";
import { HttpStatus, Injectable } from "@nestjs/common";
import { and, eq, gt, ne, notExists, sql } from "drizzle-orm";
import { AppException } from "../../common/exceptions/app.exception";
import { BaseRepository } from "../../infrastructures/db/base.repository";
import type { VerifiedIdentity } from "../../infrastructures/social/social.type";
import type { LoginGuest, SessionTransaction, TokenPair } from "./account.type";
import { authSessions, legacySessionId } from "./auth-session.schema";
import { userIdentities } from "./user-identity.schema";

@Injectable()
export class LoginRepository extends BaseRepository {
  async ensureGuest(guest: LoginGuest, tx?: SessionTransaction): Promise<void> {
    const db = tx ?? this.db;
    if (tx) {
      // 같은 게스트가 여러 기기에서 동시에 첫 연결을 요청해도 한 번만 승격한다.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${guest.uid}, 0))`,
      );
    }
    const linked = db
      .select({ id: userIdentities.id })
      .from(userIdentities)
      .where(eq(userIdentities.authUid, guest.uid));
    const query = db
      .select({ id: authSessions.id })
      .from(authSessions)
      .where(
        and(
          eq(authSessions.id, guest.sid),
          eq(authSessions.authUid, guest.uid),
          ne(authSessions.id, legacySessionId(guest.uid)),
          gt(authSessions.expiresAt, sql`now()`),
          notExists(linked),
        ),
      );
    const [session] = await (tx ? query.for("update") : query);
    if (!session) {
      throw new AppException(
        "UNAUTHORIZED",
        "유효한 게스트 세션이 아닙니다.",
        HttpStatus.UNAUTHORIZED,
      );
    }
  }

  async login(
    identity: VerifiedIdentity,
    guest: LoginGuest | undefined,
    issue: (authUid: string, tx: SessionTransaction) => Promise<TokenPair>,
  ): Promise<TokenPair> {
    return this.db.transaction(async (tx) => {
      // 외부 검증 중 로그아웃하거나 다른 기기에서 승격했을 수 있어 잠근 뒤 다시 확인한다.
      if (guest) await this.ensureGuest(guest, tx);
      const authUid = await this.resolveOwner(
        tx,
        identity,
        guest?.uid ?? randomUUID(),
      );
      return issue(authUid, tx);
    });
  }

  private async resolveOwner(
    tx: SessionTransaction,
    identity: VerifiedIdentity,
    newAuthUid: string,
  ): Promise<string> {
    const owner = { authUid: userIdentities.authUid };
    const providerKey = [userIdentities.provider, userIdentities.providerSub];
    const apple =
      identity.provider === "apple"
        ? {
            appleRefreshToken: identity.appleRefreshToken,
            appleClientId: identity.appleClientId,
          }
        : undefined;
    const insert = tx.insert(userIdentities).values({
      authUid: newAuthUid,
      provider: identity.provider,
      providerSub: identity.sub,
      ...apple,
    });

    // 동시 첫 로그인도 하나의 계정으로 모인다. 재로그인 시 소유자와 최초 연결일은 유지한다.
    const [saved] = apple
      ? await insert
          .onConflictDoUpdate({ target: providerKey, set: apple })
          .returning(owner)
      : await insert
          .onConflictDoNothing({ target: providerKey })
          .returning(owner);
    if (saved) return saved.authUid;
    const [existing] = await tx
      .select(owner)
      .from(userIdentities)
      .where(
        and(
          eq(userIdentities.provider, identity.provider),
          eq(userIdentities.providerSub, identity.sub),
        ),
      )
      .for("share");
    if (!existing) throw new Error("로그인할 소셜 계정을 찾을 수 없습니다.");
    return existing.authUid;
  }
}
