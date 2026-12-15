import { HttpStatus, Injectable } from "@nestjs/common";
import { AppException } from "../../common/exceptions/app.exception";
import { SocialVerifier } from "../../infrastructures/social/social-verifier";
import type { IdentityProvider, SocialCredential } from "./account.dto";
import { IdentityRepository } from "./identity.repository";
import { WithdrawalRepository } from "./withdrawal.repository";

/** 로그인 수단 변경과 탈퇴는 구버전 Firebase 토큰을 꾹 토큰으로 교환한 뒤에만 허용한다. */
function requireSessionId(sid: string | null): string {
  if (sid === null) {
    throw new AppException(
      "GGUK_SESSION_REQUIRED",
      "계정을 변경하려면 꾹 세션이 필요합니다.",
      HttpStatus.FORBIDDEN,
    );
  }
  return sid;
}

@Injectable()
export class IdentityService {
  constructor(
    private readonly identities: IdentityRepository,
    private readonly social: SocialVerifier,
    private readonly withdrawal: WithdrawalRepository,
  ) {}

  async link(
    authUid: string,
    sid: string | null,
    credential: SocialCredential,
  ) {
    const sessionId = requireSessionId(sid);
    // 게스트나 종료된 세션은 Apple의 일회용 인가 코드를 교환하기 전에 거절한다.
    await this.identities.ensureCanLink(authUid, sessionId);
    const identity = await this.social.verify(credential);
    return this.identities.link(authUid, sessionId, identity);
  }

  async unlink(
    authUid: string,
    sid: string | null,
    provider: IdentityProvider,
  ) {
    const sessionId = requireSessionId(sid);
    await this.identities.unlink(
      authUid,
      sessionId,
      provider,
      (token, clientId) => this.social.revokeApple(token, clientId),
    );
    return { ok: true };
  }

  async withdraw(authUid: string, sid: string | null) {
    await this.withdrawal.withdraw(
      authUid,
      requireSessionId(sid),
      (token, clientId) => this.social.revokeApple(token, clientId),
    );
    return { ok: true };
  }
}
