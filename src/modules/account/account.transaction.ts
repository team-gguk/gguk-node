import { and, eq, gt, sql } from "drizzle-orm";
import { invalidToken } from "../../infrastructures/auth/token-verifier";
import type { DatabaseService } from "../../infrastructures/db/database.service";
import type { SessionTransaction } from "./account.type";
import { authSessions } from "./auth-session.schema";

/** 프로필 등록과 계정 변경을 같은 authUid 단위로 직렬화한다. */
export function lockAccount(tx: SessionTransaction, authUid: string) {
  return tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${authUid}, 0))`,
  );
}

/** 서명이 유효해도 세션이 이미 교체되거나 폐기됐을 수 있다. */
export async function ensureActiveSession(
  db: DatabaseService["db"] | SessionTransaction,
  authUid: string,
  sid: string,
): Promise<void> {
  const [session] = await db
    .select({ id: authSessions.id })
    .from(authSessions)
    .where(
      and(
        eq(authSessions.id, sid),
        eq(authSessions.authUid, authUid),
        gt(authSessions.expiresAt, sql`now()`),
      ),
    )
    .for("share");
  if (!session) throw invalidToken();
}
