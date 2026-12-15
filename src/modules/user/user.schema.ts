import { isNull } from "drizzle-orm";
import {
  type AnyPgColumn,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

/** 프로필 아바타. color 외 표현 필드는 기획 확정에 따라 확장된다. */
export type UserAvatar = {
  color: string;
};

export const users = pgTable(
  "users",
  {
    id: uuid().primaryKey().defaultRandom(),
    /*
     * 인증 주체 ID. 꾹이 발급하거나 구버전 앱의 Firebase 익명 uid를 이어 쓴다.
     * 소셜 계정을 연결해도 바뀌지 않는다.
     */
    authUid: text().notNull(),
    // 공백 포함 한글/영문 2~15자, 특수문자 불가 (PR 리뷰 확정 정책)
    nickname: varchar({ length: 15 }).notNull(),
    // 프로필 아바타 객체. 확장 필드를 수용하도록 jsonb로 보관합니다.
    avatar: jsonb().$type<UserAvatar>(),
    // 이관 전에 큐에 들어간 핀 저장 작업에만 사용한다. 탈퇴한 계정은 연결하지 않는다.
    mergedIntoId: uuid().references((): AnyPgColumn => users.id),
    createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp({ withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
    // soft delete 시각. NULL이면 활성 레코드입니다.
    deletedAt: timestamp({ withTimezone: true }),
  },
  // 탈퇴 행이 auth_uid를 계속 점유하면 같은 계정으로 재가입할 수 없으므로,
  // 살아있는 행끼리만 유니크하도록 부분 인덱스를 씁니다.
  (t) => [
    uniqueIndex("users_auth_uid_active_unique")
      .on(t.authUid)
      .where(isNull(t.deletedAt)),
  ],
);
