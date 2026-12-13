import { Injectable } from "@nestjs/common";
import { SocialVerifier } from "../../infrastructures/social/social-verifier";
import { requireSessionId } from "./require-session-id";
import { WithdrawalRepository } from "./withdrawal.repository";

@Injectable()
export class WithdrawalService {
  constructor(
    private readonly accounts: WithdrawalRepository,
    private readonly social: SocialVerifier,
  ) {}

  async withdraw(authUid: string, sid: string | null) {
    await this.accounts.withdraw(
      authUid,
      requireSessionId(sid),
      (token, clientId) => this.social.revokeApple(token, clientId),
    );
    return { ok: true };
  }
}
