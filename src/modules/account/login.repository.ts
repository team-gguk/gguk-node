import { randomUUID } from "node:crypto";
import { HttpStatus, Injectable } from "@nestjs/common";
import { and, eq, gt, ne, notExists, sql } from "drizzle-orm";
import { AppException } from "../../common/exceptions/app.exception";
import { BaseRepository } from "../../infrastructures/db/base.repository";
import type { VerifiedIdentity } from "../../infrastructures/social/social.type";
import { lockAccount } from "./account.transaction";
import type { LoginGuest, SessionTransaction, TokenPair } from "./account.type";
import { authSessions, legacySessionId } from "./auth-session.schema";
import { migrateGuestData } from "./guest-migration";
import { userIdentities } from "./user-identity.schema";

class IdentityOwnerChanged extends Error {}

@Injectable()
export class LoginRepository extends BaseRepository {
  async ensureGuest(guest: LoginGuest, tx?: SessionTransaction): Promise<void> {
    const db = tx ?? this.db;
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
    const attempt = () =>
      this.db.transaction(async (tx) => {
        const owner =
          guest && (await this.lockLoginAccounts(tx, guest, identity));
        const authUid = await this.resolveOwner(
          tx,
          identity,
          guest?.uid ?? randomUUID(),
        );
        if (guest && authUid !== guest.uid) {
          // 다른 요청이 먼저 연결했다면 새 소유자의 lock을 잡고 다시 시작한다.
          if (authUid !== owner) throw new IdentityOwnerChanged();
          await migrateGuestData(tx, guest, authUid);
        }
        return issue(authUid, tx);
      });
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof IdentityOwnerChanged)) throw error;
      // 소셜 검증(특히 Apple의 일회용 코드 교환)은 반복하지 않는다.
      return attempt();
    }
  }

  private async lockLoginAccounts(
    tx: SessionTransaction,
    guest: LoginGuest,
    identity: VerifiedIdentity,
  ) {
    const [owner] = await tx
      .select({ authUid: userIdentities.authUid })
      .from(userIdentities)
      .where(
        and(
          eq(userIdentities.provider, identity.provider),
          eq(userIdentities.providerSub, identity.sub),
        ),
      );
    // 연결 해제·탈퇴와 마찬가지로 identity row보다 계정 lock을 먼저 획득한다.
    const uids = owner ? [guest.uid, owner.authUid].sort() : [guest.uid];
    for (const uid of uids) await lockAccount(tx, uid);
    await this.ensureGuest(guest, tx);
    return owner?.authUid;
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
    // 해제와 재로그인이 겹쳐도, 로그인할 신원과 소유자를 같은 문장에서 확정한다.
    const [saved] = await insert
      .onConflictDoUpdate({
        target: providerKey,
        set: apple ?? { providerSub: identity.sub },
      })
      .returning(owner);
    return saved.authUid;
  }
}
