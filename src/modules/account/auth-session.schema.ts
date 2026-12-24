import { and, eq, gt, sql } from "drizzle-orm";
import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * 꾹이 발급한 로그인 세션. 기기마다 하나씩 생긴다.
 * 프로필 등록 전 계정도 세션을 가지므로 users와 외래키로 묶지 않는다.
 */
export const authSessions = pgTable(
  "auth_sessions",
  {
    // access 토큰의 sid
    id: uuid().primaryKey().defaultRandom(),
    authUid: text().notNull(),
    // refresh 토큰을 회전할 때마다 1씩 올린다. 직전 값은 rotated_at부터 60초 동안만 받는다.
    generation: integer().notNull().default(0),
    rotatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
    fcmToken: text(),
    // 푸시 토큰을 등록한 앱의 버전과 플랫폼. 구버전 앱은 보내지 않아 null일 수 있다.
    appVersion: text(),
    platform: text(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index().on(t.authUid), index().on(t.fcmToken)],
);

/**
 * 구버전 앱(Firebase 토큰)의 푸시 토큰을 담는 세션의 ID. 계정마다 하나다.
 * refresh 토큰을 발급하지 않으므로 이 세션으로는 로그인할 수 없다.
 */
export const legacySessionId = (authUid: string) =>
  sql<string>`md5(${authUid}::text)::uuid`;

/** 꾹 access 토큰의 소유자와 세션이 일치하고 아직 만료되지 않은 경우만 허용한다. */
export function activeSession(authUid: string, sid: string) {
  return and(
    eq(authSessions.id, sid),
    eq(authSessions.authUid, authUid),
    gt(authSessions.expiresAt, sql`now()`),
  );
}
