import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { errors, jwtVerify, SignJWT } from "jose";
import type { Env } from "../../config/env.schema";
import type { VerifiedToken } from "./auth.type";
import { invalidToken, tokenExpired } from "./token-verifier";

export const ACCESS_TOKEN_ISSUER = "https://api.gguk.org";

@Injectable()
export class AccessTokenService {
  private readonly secret: Uint8Array;

  constructor(configService: ConfigService<Env>) {
    this.secret = new TextEncoder().encode(
      configService.getOrThrow("AUTH_ACCESS_TOKEN_SECRET", { infer: true }),
    );
  }

  /** 입력이 같으면 항상 같은 토큰을 만든다. */
  async sign(
    { uid, sid }: Required<VerifiedToken>,
    issuedAt: Date,
  ): Promise<{ token: string; expiresAt: Date }> {
    const iat = Math.floor(issuedAt.getTime() / 1000);
    const exp = iat + 30 * 60;
    const token = await new SignJWT({ sid })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(ACCESS_TOKEN_ISSUER)
      .setSubject(uid)
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(this.secret);
    return { token, expiresAt: new Date(exp * 1000) };
  }

  async verify(token: string): Promise<VerifiedToken> {
    try {
      const { payload } = await jwtVerify<{ sub: string; sid: string }>(
        token,
        this.secret,
        {
          algorithms: ["HS256"],
          issuer: ACCESS_TOKEN_ISSUER,
          requiredClaims: ["sub", "sid", "exp"],
        },
      );
      return { uid: payload.sub, sid: payload.sid };
    } catch (error) {
      throw error instanceof errors.JWTExpired
        ? tokenExpired()
        : invalidToken();
    }
  }
}
