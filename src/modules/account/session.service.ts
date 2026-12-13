import { createHmac, timingSafeEqual } from "node:crypto";
import { HttpStatus, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AppException } from "../../common/exceptions/app.exception";
import type { Env } from "../../config/env.schema";
import { AccessTokenService } from "../../infrastructures/auth/access-token.service";
import type {
  SessionSource,
  SessionTransaction,
  TokenPair,
} from "./account.type";
import { type AuthSession, SessionRepository } from "./session.repository";

@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);
  private readonly refreshSecret: string;

  constructor(
    private readonly sessionRepository: SessionRepository,
    private readonly accessTokenService: AccessTokenService,
    configService: ConfigService<Env>,
  ) {
    this.refreshSecret = configService.getOrThrow("AUTH_REFRESH_TOKEN_SECRET", {
      infer: true,
    });
  }

  /**
   * 새 세션을 만든다. refresh 토큰은 게스트 10년, 그 밖에는 90일 유효하다.
   * /auth/guest는 기본값으로 구버전 세션을 승계한다. 소셜 로그인은 현재 기기의
   * 게스트 세션을 지정하거나, "new"로 기존 기기와 독립된 세션을 발급한다.
   */
  async issue(
    authUid: string,
    source: SessionSource = "legacy",
    tx?: SessionTransaction,
  ): Promise<TokenPair> {
    const now = new Date();
    const session = await this.sessionRepository.create(
      {
        authUid,
        rotatedAt: now,
        expiresAt: await this.expiresAt(authUid, now, tx),
      },
      source,
      tx,
    );
    return await this.toTokenPair(session);
  }

  async refresh(refreshToken: string): Promise<TokenPair> {
    const parsed = this.parseRefreshToken(refreshToken);
    if (!parsed) throw invalidRefreshToken();

    const now = new Date();
    const session = await this.sessionRepository.findActive(parsed.sid, now);
    if (!session) throw invalidRefreshToken();

    // 응답을 놓친 앱이 다시 요청할 수 있게 60초 동안 같은 쌍을 준다. access 토큰 수명보다 짧아야 한다.
    const graceStart = new Date(now.getTime() - 60 * 1000);
    const current =
      (await this.sessionRepository.rotate(
        session.id,
        parsed.generation,
        graceStart,
        {
          rotatedAt: now,
          expiresAt: await this.expiresAt(session.authUid, now),
        },
      )) ?? (await this.sessionRepository.findActive(session.id, now));
    // 그사이 로그아웃했다.
    if (!current) throw invalidRefreshToken();

    const age = current.generation - parsed.generation;
    if (age === 0 || (age === 1 && current.rotatedAt > graceStart)) {
      return await this.toTokenPair(current);
    }

    this.logger.warn({ sid: session.id, age }, "지난 refresh 토큰 재사용");
    await this.sessionRepository.delete(session.id);
    throw invalidRefreshToken();
  }

  async revoke(sid: string): Promise<void> {
    await this.sessionRepository.delete(sid);
  }

  private async expiresAt(
    authUid: string,
    now: Date,
    tx?: SessionTransaction,
  ): Promise<Date> {
    const days = (await this.sessionRepository.isGuest(authUid, tx))
      ? 3650
      : 90;
    return new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  }

  /** DB에 있는 값만 쓰므로 같은 세대에서는 항상 같은 토큰 쌍이 나온다. */
  private async toTokenPair(session: AuthSession): Promise<TokenPair> {
    const access = await this.accessTokenService.sign(
      { uid: session.authUid, sid: session.id },
      session.rotatedAt,
    );
    return {
      accessToken: access.token,
      refreshToken: this.signRefreshToken(session.id, session.generation),
      accessExpiresAt: access.expiresAt,
      refreshExpiresAt: session.expiresAt,
    };
  }

  private signRefreshToken(sid: string, generation: number): string {
    const payload = `${sid}.${generation}`;
    const signature = createHmac("sha256", this.refreshSecret)
      .update(payload)
      .digest("base64url");
    return `${payload}.${signature}`;
  }

  /** 위조된 토큰이면 DB를 조회하기 전에 거른다. */
  private parseRefreshToken(token: string) {
    const [sid = "", generation] = token.split(".");
    const actual = Buffer.from(token);
    const expected = Buffer.from(
      this.signRefreshToken(sid, Number(generation)),
    );
    return actual.length === expected.length &&
      timingSafeEqual(actual, expected)
      ? { sid, generation: Number(generation) }
      : undefined;
  }
}

function invalidRefreshToken(): AppException {
  return new AppException(
    "INVALID_REFRESH_TOKEN",
    "유효하지 않은 refresh 토큰입니다.",
    HttpStatus.UNAUTHORIZED,
  );
}
