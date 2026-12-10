import { Injectable } from "@nestjs/common";
import { SocialVerifier } from "../../infrastructures/social/social-verifier";
import type { IdentityProvider, SocialCredential } from "./account.dto";
import { IdentityRepository } from "./identity.repository";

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
    // 세션이 이미 종료되었다면 Apple 일회용 코드를 소비하지 않는다.
    await this.identities.ensureSession(authUid, sid);
    const identity = await this.social.verify(credential);
    return this.identities.link(authUid, sid, identity);
  }

  async unlink(
    authUid: string,
    sid: string | null,
    provider: IdentityProvider,
  ) {
    await this.identities.unlink(authUid, sid, provider, (token, clientId) =>
      this.social.revokeApple(token, clientId),
    );
    return { ok: true };
  }
}
