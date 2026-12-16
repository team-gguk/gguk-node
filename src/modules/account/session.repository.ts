import { Injectable } from "@nestjs/common";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import { BaseRepository } from "../../infrastructures/db/base.repository";
import type { SessionSource, SessionTransaction } from "./account.type";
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

  /** 세션을 교체할 때만 해당 기기의 푸시 등록 정보를 옮긴다. */
  async create(
    values: { authUid: string; rotatedAt: Date; expiresAt: Date },
    source: SessionSource,
    outerTx?: SessionTransaction,
  ): Promise<AuthSession> {
    const createSession = async (tx: SessionTransaction) => {
      let pushRegistration:
        | Pick<AuthSession, "fcmToken" | "appVersion" | "platform">
        | undefined;
      if (source !== "new") {
        const sid =
          source === "legacy" ? legacySessionId(values.authUid) : source.sid;
        const [previous] = await tx
          .delete(authSessions)
          .where(eq(authSessions.id, sid))
          .returning({
            fcmToken: authSessions.fcmToken,
            appVersion: authSessions.appVersion,
            platform: authSessions.platform,
          });
        if (previous && previous.fcmToken !== null) pushRegistration = previous;
      }
      const [session] = await tx
        .insert(authSessions)
        .values({ ...values, ...pushRegistration })
        .returning();
      return session;
    };
    return outerTx
      ? createSession(outerTx)
      : this.db.transaction(createSession);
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
