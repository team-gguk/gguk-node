import {
  type CanActivate,
  type ExecutionContext,
  HttpStatus,
  Injectable,
} from "@nestjs/common";
import { and, eq, exists, isNull, sql } from "drizzle-orm";
import {
  invalidToken,
  TokenVerifier,
} from "../../infrastructures/auth/token-verifier";
import { DatabaseService } from "../../infrastructures/db/database.service";
import {
  activeSession,
  authSessions,
} from "../../modules/account/auth-session.schema";
import { userIdentities } from "../../modules/account/user-identity.schema";
import { type UserAvatar, users } from "../../modules/user/user.schema";
import { RequestContext } from "../context/request-context";
import { AppException } from "../exceptions/app.exception";
import { authenticate, type RequestWithAuthUid } from "./auth-uid.guard";

/** 요청 유저. 가드가 식별해 요청 객체에 부착한다. */
export type RequestUser = {
  id: string;
  nickname: string;
  avatar: UserAvatar | null;
  canUseSharedRooms: boolean;
};

export type RequestWithUser = RequestWithAuthUid & {
  user?: RequestUser;
};

const profile = {
  id: users.id,
  nickname: users.nickname,
  avatar: users.avatar,
};

/**
 * Authorization Bearer 토큰을 검증하고, 그 uid로 등록된 활성
 * 유저를 조회해 요청에 부착한다.
 *
 * 토큰은 유효하지만 아직 등록 전이면 USER_NOT_REGISTERED로 구분해 응답한다 —
 * 클라이언트는 이 코드를 오류가 아니라 온보딩 진입 신호로 쓴다. 앱을 지웠다
 * 다시 깐 사용자가 여기로 떨어진다.
 */
@Injectable()
export class CurrentUserGuard implements CanActivate {
  constructor(
    private readonly tokenVerifier: TokenVerifier,
    private readonly databaseService: DatabaseService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithUser>();
    const { uid, sid } = await authenticate(request, this.tokenVerifier);

    const user = await this.findUser(uid, sid);

    if (!user) {
      throw new AppException(
        "USER_NOT_REGISTERED",
        "등록되지 않은 유저입니다.",
        HttpStatus.UNAUTHORIZED,
      );
    }

    Object.assign(request, {
      authUid: uid,
      sid,
      user,
    } satisfies RequestWithUser);
    RequestContext.setUserId(user.id);
    RequestContext.setAuthUid(uid);
    return true;
  }

  private async findUser(uid: string, sid?: string) {
    const db = this.databaseService.db;
    if (sid === undefined) {
      // 구버전 앱의 Firebase 토큰에는 꾹 세션이 없다.
      const [user] = await db
        .select(profile)
        .from(users)
        .where(and(eq(users.authUid, uid), isNull(users.deletedAt)))
        .limit(1);
      return user && { ...user, canUseSharedRooms: true };
    }
    // 세션 교환 후에도 기존 공동방 멤버십은 남아 있다. 현재 연결된 소셜 계정으로
    // 이용 권한을 판단해야 다른 기기에서 로그인한 경우도 즉시 반영된다.
    const identity = db
      .select({ one: sql`1` })
      .from(userIdentities)
      .where(eq(userIdentities.authUid, uid));
    // 세션과 프로필을 한 번에 조회한다. LEFT JOIN으로 폐기된 세션과 등록 전 상태를 구분한다.
    const [session] = await db
      .select({
        user: profile,
        canUseSharedRooms: sql<boolean>`${exists(identity)}`,
      })
      .from(authSessions)
      .leftJoin(
        users,
        and(eq(users.authUid, authSessions.authUid), isNull(users.deletedAt)),
      )
      .where(activeSession(uid, sid))
      .limit(1);
    if (!session) throw invalidToken();
    return (
      session.user && {
        ...session.user,
        canUseSharedRooms: session.canUseSharedRooms,
      }
    );
  }
}
