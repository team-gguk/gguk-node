import { Injectable } from "@nestjs/common";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import { BaseRepository } from "../../infrastructures/db/base.repository";
import type { SessionTransaction } from "./account.type";
import { authSessions, legacySessionId } from "./auth-session.schema";
import { userIdentities } from "./user-identity.schema";

export type AuthSession = typeof authSessions.$inferSelect;

@Injectable()
export class SessionRepository extends BaseRepository {
  async isGuest(authUid: string, tx?: SessionTransaction): Promise<boolean> {
    const [identity] = await (tx ?? this.db)
      .select({ id: userIdentities.id })
      .from(userIdentities)
      .where(eq(userIdentities.authUid, authUid))
      .limit(1);
    return !identity;
  }

  /** 교체할 세션(없으면 구버전 앱의 세션)을 지우고 푸시 토큰을 새 세션으로 옮긴다. */
  async create(
    values: { authUid: string; rotatedAt: Date; expiresAt: Date },
    replaceSid?: string,
    outerTx?: SessionTransaction,
  ): Promise<AuthSession> {
    const replace = async (tx: SessionTransaction) => {
      const [previous] = await tx
        .delete(authSessions)
        .where(
          eq(authSessions.id, replaceSid ?? legacySessionId(values.authUid)),
        )
        .returning({ fcmToken: authSessions.fcmToken });
      const [session] = await tx
        .insert(authSessions)
        .values({ ...values, fcmToken: previous?.fcmToken })
        .returning();
      return session;
    };
    return outerTx ? replace(outerTx) : this.db.transaction(replace);
  }

  async findActive(sid: string, now: Date): Promise<AuthSession | undefined> {
    const [session] = await this.db
      .select()
      .from(authSessions)
      .where(and(eq(authSessions.id, sid), gt(authSessions.expiresAt, now)))
      .limit(1);
    return session;
  }

  /** 동시에 요청해도 한 번만 교체되도록, 조건이 모두 맞을 때만 세대를 올린다. */
  async rotate(
    sid: string,
    generation: number,
    rotatedBefore: Date,
    values: { rotatedAt: Date; expiresAt: Date },
  ): Promise<AuthSession | undefined> {
    const [session] = await this.db
      .update(authSessions)
      .set({ ...values, generation: sql`${authSessions.generation} + 1` })
      .where(
        and(
          eq(authSessions.id, sid),
          eq(authSessions.generation, generation),
          lte(authSessions.rotatedAt, rotatedBefore),
        ),
      )
      .returning();
    return session;
  }

  async delete(sid: string): Promise<void> {
    await this.db.delete(authSessions).where(eq(authSessions.id, sid));
  }
}
