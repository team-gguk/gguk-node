import { Injectable } from "@nestjs/common";
import { decodeJwt } from "jose";
import {
  ACCESS_TOKEN_ISSUER,
  AccessTokenService,
} from "./access-token.service";
import type { VerifiedToken } from "./auth.type";
import { FirebaseTokenVerifier } from "./firebase-token-verifier";
import { TokenVerifier } from "./token-verifier";

/** 꾹 토큰과 구버전 앱의 Firebase 토큰을 함께 받는다. */
@Injectable()
export class MigratingTokenVerifier extends TokenVerifier {
  constructor(
    private readonly accessTokenService: AccessTokenService,
    private readonly firebaseTokenVerifier: FirebaseTokenVerifier,
  ) {
    super();
  }

  verify(token: string): Promise<VerifiedToken> {
    // 검증 전의 iss는 검증기를 고르는 데만 쓴다. 서명은 고른 검증기가 확인한다.
    return isGgukToken(token)
      ? this.accessTokenService.verify(token)
      : this.firebaseTokenVerifier.verify(token);
  }
}

function isGgukToken(token: string): boolean {
  try {
    return decodeJwt(token).iss === ACCESS_TOKEN_ISSUER;
  } catch {
    return false;
  }
}
