import {
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { IdentityProvider } from "./account.dto";

/** 계정에 연결된 소셜 로그인 수단. 연결이 하나도 없는 계정이 게스트다. */
export const userIdentities = pgTable(
  "user_identities",
  {
    id: uuid().primaryKey().defaultRandom(),
    authUid: text().notNull(),
    provider: text().$type<IdentityProvider>().notNull(),
    // 제공자 ID 토큰의 sub
    providerSub: text().notNull(),
    // 연결 해제나 탈퇴 때 Apple 토큰을 폐기하는 데 쓴다. Apple 연결에만 있다.
    appleRefreshToken: text(),
    // refresh token을 발급한 Apple 클라이언트(번들 ID). 폐기 요청에 필요하다.
    appleClientId: text(),
    linkedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("user_identities_provider_provider_sub_unique").on(
      t.provider,
      t.providerSub,
    ),
    uniqueIndex("user_identities_auth_uid_provider_unique").on(
      t.authUid,
      t.provider,
    ),
  ],
);
