import { sql } from "drizzle-orm";
import type { SessionTransaction } from "./account.type";

/** 같은 계정의 게스트 승격과 로그인 수단 변경을 직렬화한다. */
export function lockAccount(tx: SessionTransaction, authUid: string) {
  return tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${authUid}, 0))`,
  );
}
