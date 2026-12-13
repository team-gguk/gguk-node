import { HttpStatus, Injectable } from "@nestjs/common";
import * as v from "valibot";
import { AppException } from "../../common/exceptions/app.exception";
import { TokenVerifier } from "../../infrastructures/auth/token-verifier";
import { SocialVerifier } from "../../infrastructures/social/social-verifier";
import type { SocialCredential } from "./account.dto";
import type { LoginGuest, TokenPair } from "./account.type";
import { LoginRepository } from "./login.repository";
import { SessionService } from "./session.service";

const sessionIdSchema = v.pipe(v.string(), v.uuid());

@Injectable()
export class LoginService {
  constructor(
    private readonly tokens: TokenVerifier,
    private readonly social: SocialVerifier,
    private readonly accounts: LoginRepository,
    private readonly sessions: SessionService,
  ) {}

  async login(
    credential: SocialCredential,
    authorization?: string,
  ): Promise<TokenPair> {
    const guest =
      authorization === undefined
        ? undefined
        : await this.verifyGuestToken(authorization);
    // 거절할 세션이면 Apple의 일회용 인가 코드를 교환하지 않는다.
    if (guest) await this.accounts.ensureGuest(guest);
    const identity = await this.social.verify(credential);
    return this.accounts.login(identity, guest, (authUid, tx) =>
      this.sessions.issue(authUid, guest ?? "new", tx),
    );
  }

  private async verifyGuestToken(authorization: string): Promise<LoginGuest> {
    const token = /^Bearer +([^\s,]+)$/i.exec(authorization.trim())?.[1];
    if (token) {
      const { uid, sid } = await this.tokens.verify(token);
      if (sid && v.is(sessionIdSchema, sid)) return { uid, sid };
    }
    // Firebase 토큰은 /auth/guest에서 꾹 세션을 발급받은 뒤 사용한다.
    throw new AppException(
      "UNAUTHORIZED",
      "게스트 access 토큰이 필요합니다.",
      HttpStatus.UNAUTHORIZED,
    );
  }
}
