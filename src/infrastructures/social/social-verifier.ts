import { HttpStatus, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  createRemoteJWKSet,
  decodeJwt,
  errors,
  importPKCS8,
  type JWTPayload,
  type JWTVerifyGetKey,
  jwtVerify,
  SignJWT,
} from "jose";
import { AppException } from "../../common/exceptions/app.exception";
import type { Env } from "../../config/env.schema";
import type {
  SocialCredentialInput,
  SocialProvider,
  VerifiedIdentity,
} from "./social.type";

/** 제공자별 공개키 주소. 키가 회전하므로 jose가 캐시와 재조회를 맡는다. */
const JWKS_URLS: Record<SocialProvider, URL> = {
  google: new URL("https://www.googleapis.com/oauth2/v3/certs"),
  kakao: new URL("https://kauth.kakao.com/.well-known/jwks.json"),
  apple: new URL("https://appleid.apple.com/auth/keys"),
};

/** ID 토큰의 iss. Google은 스킴이 없는 레거시 표기도 같은 발급자다. */
const ISSUERS: Record<SocialProvider, string[]> = {
  google: ["https://accounts.google.com", "accounts.google.com"],
  kakao: ["https://kauth.kakao.com"],
  apple: ["https://appleid.apple.com"],
};

/** 세 제공자 모두 ID 토큰은 RS256으로 서명한다. */
const ID_TOKEN_ALGORITHMS = ["RS256"];

const APPLE_AUDIENCE = "https://appleid.apple.com";
const APPLE_TOKEN_URL = "https://appleid.apple.com/auth/token";
const APPLE_REVOKE_URL = "https://appleid.apple.com/auth/revoke";
/** Apple client secret은 6개월까지 가능하지만, 요청마다 새로 만들므로 짧게 둔다. */
const APPLE_CLIENT_SECRET_TTL_SECONDS = 300;

const PROVIDER_TIMEOUT_MS = 5_000;

/** 토큰 자체가 잘못된 경우. 나머지 오류는 제공자·설정 문제로 본다. */
const INVALID_TOKEN_ERRORS = [
  errors.JWTExpired,
  errors.JWTClaimValidationFailed,
  errors.JWSSignatureVerificationFailed,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
  errors.JWSInvalid,
  errors.JWTInvalid,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys,
] as const;

/** Apple 토큰 엔드포인트가 돌려주는 오류 본문. 로그용으로만 쓴다. */
type AppleError = { code?: string; description?: string };

function formatAppleError(status: number, error: AppleError): string {
  const code = error.code ? ` ${error.code}` : "";
  const description = error.description ? ` (${error.description})` : "";

  return `${status}${code}${description}`;
}

/**
 * 소셜 제공자가 발급한 ID 토큰이 진짜인지, 누구 것인지 확인한다.
 *
 * 서명, iss, aud, exp만 검증하고 sub 외의 클레임은 쓰지 않는다. 계정 생성·세션 발급은
 * 하지 않는다. Apple만 authorizationCode를 refresh 토큰으로 교환해 돌려주고,
 * revokeApple로 그 토큰을 폐기한다.
 */
@Injectable()
export class SocialVerifier {
  private readonly logger = new Logger(SocialVerifier.name);
  private readonly jwks = new Map<SocialProvider, JWTVerifyGetKey>();

  constructor(private readonly configService: ConfigService<Env>) {}

  async verify({
    provider,
    idToken,
    authorizationCode,
  }: SocialCredentialInput): Promise<VerifiedIdentity> {
    switch (provider) {
      case "google":
        return this.verifyGoogle(idToken);
      case "kakao":
        return this.verifyKakao(idToken);
      case "apple":
        return this.verifyApple(idToken, authorizationCode);
    }
  }

  async revokeApple(refreshToken: string, clientId: string): Promise<void> {
    const clientSecret = await this.createAppleClientSecret(clientId);
    const response = await this.requestApple(APPLE_REVOKE_URL, {
      token: refreshToken,
      token_type_hint: "refresh_token",
      client_id: clientId,
      client_secret: clientSecret,
    });

    if (response.ok) {
      return;
    }

    const error = await this.readAppleError(response);
    // 이미 해제됐거나 만료된 토큰은 "연결 없음"이라는 목적이 달성된 상태로 본다.
    if (error.code === "invalid_grant") {
      this.logger.warn(
        `Apple 토큰이 이미 무효입니다 (${formatAppleError(response.status, error)}).`,
      );
      return;
    }

    throw this.providerUnavailable(
      "apple",
      new Error(`revoke 실패: ${formatAppleError(response.status, error)}`),
    );
  }

  private async verifyGoogle(idToken: string): Promise<VerifiedIdentity> {
    const audience = this.requireList("GOOGLE_CLIENT_IDS", "google");
    const payload = await this.verifyIdToken("google", idToken, audience);

    return { provider: "google", sub: this.requireSub("google", payload) };
  }

  private async verifyKakao(idToken: string): Promise<VerifiedIdentity> {
    const audience = this.requireValue("KAKAO_NATIVE_APP_KEY", "kakao");
    const payload = await this.verifyIdToken("kakao", idToken, [audience]);

    return { provider: "kakao", sub: this.requireSub("kakao", payload) };
  }

  private async verifyApple(
    idToken: string,
    authorizationCode: string | undefined,
  ): Promise<VerifiedIdentity> {
    const audience = this.requireList("IOS_BUNDLE_IDS", "apple");
    const payload = await this.verifyIdToken("apple", idToken, audience);
    const sub = this.requireSub("apple", payload);
    // 여러 번들 중 실제로 이 토큰을 발급한 클라이언트를 골라야 교환·폐기가 맞는다.
    const clientId = this.requireAudienceMember("apple", payload, audience);

    if (!authorizationCode) {
      throw this.invalidToken(
        "apple",
        new Error("authorizationCode가 없습니다."),
      );
    }

    const appleRefreshToken = await this.exchangeAppleCode(
      authorizationCode,
      clientId,
      sub,
    );

    return {
      provider: "apple",
      sub,
      appleRefreshToken,
      appleClientId: clientId,
    };
  }

  private async verifyIdToken(
    provider: SocialProvider,
    idToken: string,
    audience: string[],
  ): Promise<JWTPayload> {
    try {
      const { payload } = await jwtVerify(idToken, this.getJwks(provider), {
        issuer: ISSUERS[provider],
        audience,
        algorithms: ID_TOKEN_ALGORITHMS,
        // jose는 exp가 있을 때만 검사하므로 없는 토큰을 명시적으로 거절한다.
        requiredClaims: ["exp"],
      });

      return payload;
    } catch (error) {
      if (
        INVALID_TOKEN_ERRORS.some((ErrorClass) => error instanceof ErrorClass)
      ) {
        throw this.invalidToken(provider, error);
      }

      throw this.providerUnavailable(provider, error);
    }
  }

  private getJwks(provider: SocialProvider): JWTVerifyGetKey {
    let jwks = this.jwks.get(provider);

    if (!jwks) {
      jwks = createRemoteJWKSet(JWKS_URLS[provider], {
        timeoutDuration: PROVIDER_TIMEOUT_MS,
      });
      this.jwks.set(provider, jwks);
    }

    return jwks;
  }

  private async exchangeAppleCode(
    authorizationCode: string,
    clientId: string,
    expectedSub: string,
  ): Promise<string> {
    const clientSecret = await this.createAppleClientSecret(clientId);
    const response = await this.requestApple(APPLE_TOKEN_URL, {
      grant_type: "authorization_code",
      code: authorizationCode,
      client_id: clientId,
      client_secret: clientSecret,
    });

    if (!response.ok) {
      const error = await this.readAppleError(response);

      // 만료·재사용된 코드처럼 사용자 입력 문제만 401로 돌려준다.
      if (error.code === "invalid_grant") {
        throw this.invalidToken(
          "apple",
          new Error(
            `code 교환 실패: ${formatAppleError(response.status, error)}`,
          ),
        );
      }

      throw this.providerUnavailable(
        "apple",
        new Error(
          `code 교환 실패: ${formatAppleError(response.status, error)}`,
        ),
      );
    }

    const body = (await response.json().catch(() => null)) as {
      refresh_token?: unknown;
      id_token?: unknown;
    } | null;

    if (typeof body?.refresh_token !== "string" || !body.refresh_token) {
      throw this.providerUnavailable(
        "apple",
        new Error("code 교환 응답에 refresh_token이 없습니다."),
      );
    }

    if (typeof body.id_token !== "string" || !body.id_token) {
      throw this.providerUnavailable(
        "apple",
        new Error("code 교환 응답에 id_token이 없습니다."),
      );
    }

    // TLS로 Apple에서 직접 받은 응답이라 서명 검증 없이 sub만 대조한다.
    let idTokenPayload: JWTPayload;

    try {
      idTokenPayload = decodeJwt(body.id_token);
    } catch (error) {
      throw this.providerUnavailable("apple", error);
    }

    if (idTokenPayload.sub !== expectedSub) {
      throw this.invalidToken(
        "apple",
        new Error("code 교환 응답의 sub가 ID 토큰과 다릅니다."),
      );
    }

    return body.refresh_token;
  }

  private async createAppleClientSecret(clientId: string): Promise<string> {
    const keyId = this.requireValue("APPLE_KEY_ID", "apple");
    const teamId = this.requireValue("IOS_TEAM_ID", "apple");
    const encodedPrivateKey = this.requireValue("APPLE_PRIVATE_KEY", "apple");
    const issuedAt = Math.floor(Date.now() / 1000);

    try {
      const pem = Buffer.from(encodedPrivateKey, "base64")
        .toString("utf8")
        .trim();
      const privateKey = await importPKCS8(pem, "ES256");

      return await new SignJWT({})
        .setProtectedHeader({ alg: "ES256", kid: keyId })
        .setIssuer(teamId)
        .setAudience(APPLE_AUDIENCE)
        .setSubject(clientId)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + APPLE_CLIENT_SECRET_TTL_SECONDS)
        .sign(privateKey);
    } catch (error) {
      throw this.providerUnavailable("apple", error);
    }
  }

  private async requestApple(
    url: string,
    params: Record<string, string>,
  ): Promise<Response> {
    try {
      return await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(params),
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      });
    } catch (error) {
      throw this.providerUnavailable("apple", error);
    }
  }

  private async readAppleError(response: Response): Promise<AppleError> {
    try {
      const body = (await response.json()) as {
        error?: unknown;
        error_description?: unknown;
      };

      return {
        code: typeof body.error === "string" ? body.error : undefined,
        description:
          typeof body.error_description === "string"
            ? body.error_description
            : undefined,
      };
    } catch {
      return {};
    }
  }

  private requireAudienceMember(
    provider: SocialProvider,
    payload: JWTPayload,
    allowed: string[],
  ): string {
    const claims = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    const match = claims.find(
      (claim): claim is string =>
        typeof claim === "string" && allowed.includes(claim),
    );

    if (!match) {
      throw this.invalidToken(
        provider,
        new Error("aud가 허용 목록에 없습니다."),
      );
    }

    return match;
  }

  private requireSub(provider: SocialProvider, payload: JWTPayload): string {
    if (typeof payload.sub !== "string" || !payload.sub) {
      throw this.invalidToken(provider, new Error("sub가 없습니다."));
    }

    return payload.sub;
  }

  private requireValue<K extends keyof Env>(
    key: K,
    provider: SocialProvider,
  ): string {
    const value = this.configService.get(key, { infer: true });

    if (typeof value !== "string" || !value) {
      throw this.providerUnavailable(
        provider,
        new Error(`${String(key)} 미설정`),
      );
    }

    return value;
  }

  private requireList<K extends keyof Env>(
    key: K,
    provider: SocialProvider,
  ): string[] {
    const values = this.requireValue(key, provider)
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0);

    if (values.length === 0) {
      throw this.providerUnavailable(
        provider,
        new Error(`${String(key)}에 유효한 값이 없습니다.`),
      );
    }

    return values;
  }

  private invalidToken(provider: SocialProvider, cause: unknown): AppException {
    this.logger.warn(
      `소셜 ID 토큰 검증 실패 (${provider}): ${this.describeError(cause)}`,
    );

    return new AppException(
      "INVALID_SOCIAL_TOKEN",
      "소셜 토큰이 유효하지 않습니다.",
      HttpStatus.UNAUTHORIZED,
    );
  }

  private providerUnavailable(
    provider: SocialProvider,
    cause: unknown,
  ): AppException {
    this.logger.error(
      `소셜 제공자 연동 실패 (${provider}): ${this.describeError(cause)}`,
    );

    return new AppException(
      "PROVIDER_UNAVAILABLE",
      "소셜 로그인 제공자를 일시적으로 사용할 수 없습니다.",
      HttpStatus.BAD_GATEWAY,
    );
  }

  private describeError(error: unknown): string {
    return error instanceof Error
      ? `${error.name}: ${error.message}`
      : String(error);
  }
}
