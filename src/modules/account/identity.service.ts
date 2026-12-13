import { Injectable } from "@nestjs/common";
import { SocialVerifier } from "../../infrastructures/social/social-verifier";
import type { IdentityProvider, SocialCredential } from "./account.dto";
import { IdentityRepository } from "./identity.repository";
import { requireSessionId } from "./require-session-id";

@Injectable()
export class IdentityService {
  constructor(
    private readonly identities: IdentityRepository,
    private readonly social: SocialVerifier,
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
}
