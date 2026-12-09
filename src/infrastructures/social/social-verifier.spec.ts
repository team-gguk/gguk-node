import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { HttpStatus } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  exportJWK,
  exportPKCS8,
  type GenerateKeyPairResult,
  generateKeyPair,
  type JWK,
  jwtVerify,
  SignJWT,
} from "jose";
import type { Env } from "../../config/env.schema";
import { SocialVerifier } from "./social-verifier";

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const KAKAO_JWKS_URL = "https://kauth.kakao.com/.well-known/jwks.json";
const APPLE_JWKS_URL = "https://appleid.apple.com/auth/keys";
const APPLE_TOKEN_URL = "https://appleid.apple.com/auth/token";
const APPLE_REVOKE_URL = "https://appleid.apple.com/auth/revoke";
const APPLE_AUDIENCE = "https://appleid.apple.com";

const KID = "test-kid";
const GOOGLE_CLIENT_ID = "google-client-id.apps.googleusercontent.com";
const GOOGLE_ISSUER = "https://accounts.google.com";
const KAKAO_ISSUER = "https://kauth.kakao.com";
const KAKAO_NATIVE_APP_KEY = "kakao-native-app-key";
const APPLE_ISSUER = "https://appleid.apple.com";
const APPLE_BUNDLE_ID = "com.mashup.teamMino";
const APPLE_TEAM_ID = "ABCDE12345";
const APPLE_KEY_ID = "FGHIJ67890";

const originalFetch = globalThis.fetch;

let idTokenKeys: GenerateKeyPairResult;
let otherIdTokenKeys: GenerateKeyPairResult;
let appleClientKeys: GenerateKeyPairResult;
let applePrivateKey: string;
let idTokenJwk: JWK;

beforeAll(async () => {
  idTokenKeys = await generateKeyPair("RS256");
  otherIdTokenKeys = await generateKeyPair("RS256");
  appleClientKeys = await generateKeyPair("ES256", {
    extractable: true,
  });
  applePrivateKey = Buffer.from(
    await exportPKCS8(appleClientKeys.privateKey),
    "utf8",
  ).toString("base64");
  idTokenJwk = {
    ...(await exportJWK(idTokenKeys.publicKey)),
    kid: KID,
    alg: "RS256",
    use: "sig",
  };
});

function jwksResponse(): Response {
  return new Response(JSON.stringify({ keys: [idTokenJwk] }), {
    headers: { "content-type": "application/json" },
  });
}

function mockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): void {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve().then(() => handler(String(input), init))) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function createVerifier(
  overrides: Record<string, unknown> = {},
): SocialVerifier {
  const configService = new ConfigService<Env>({
    GOOGLE_CLIENT_IDS: GOOGLE_CLIENT_ID,
    KAKAO_NATIVE_APP_KEY,
    IOS_BUNDLE_IDS: APPLE_BUNDLE_ID,
    IOS_TEAM_ID: APPLE_TEAM_ID,
    APPLE_KEY_ID,
    APPLE_PRIVATE_KEY: applePrivateKey,
    ...overrides,
  });

  return new SocialVerifier(configService);
}

type SignOptions = {
  issuer: string;
  audience: string;
  subject?: string;
  expiresAt?: number | string;
  privateKey?: CryptoKey;
};

function signIdToken({
  issuer,
  audience,
  subject = "social-sub",
  expiresAt = "5m",
  privateKey = idTokenKeys.privateKey,
}: SignOptions): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: KID })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(privateKey);
}

async function expectAppException(
  promise: Promise<unknown>,
  errorCode: string,
  status: HttpStatus,
): Promise<void> {
  await expect(promise).rejects.toMatchObject({ errorCode, status });
}

describe("SocialVerifier", () => {
  describe("Google", () => {
    it("유효한 ID 토큰이면 sub만 돌려준다", async () => {
      mockFetch((url) => {
        expect(url).toBe(GOOGLE_JWKS_URL);
        return jwksResponse();
      });
      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: GOOGLE_ISSUER,
        audience: GOOGLE_CLIENT_ID,
        subject: "google-sub",
      });

      await expect(
        verifier.verify({ provider: "google", idToken }),
      ).resolves.toEqual({
        provider: "google",
        sub: "google-sub",
      });
    });

    it("스킴 없는 레거시 iss도 허용한다", async () => {
      mockFetch(() => jwksResponse());
      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: "accounts.google.com",
        audience: GOOGLE_CLIENT_ID,
      });

      await expect(
        verifier.verify({ provider: "google", idToken }),
      ).resolves.toMatchObject({ sub: "social-sub" });
    });

    it("만료된 토큰은 INVALID_SOCIAL_TOKEN", async () => {
      mockFetch(() => jwksResponse());
      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: GOOGLE_ISSUER,
        audience: GOOGLE_CLIENT_ID,
        expiresAt: Math.floor(Date.now() / 1000) - 60,
      });

      await expectAppException(
        verifier.verify({ provider: "google", idToken }),
        "INVALID_SOCIAL_TOKEN",
        HttpStatus.UNAUTHORIZED,
      );
    });

    it("exp가 없는 토큰은 INVALID_SOCIAL_TOKEN", async () => {
      mockFetch(() => jwksResponse());
      const verifier = createVerifier();
      const idToken = await new SignJWT({})
        .setProtectedHeader({ alg: "RS256", kid: KID })
        .setIssuer(GOOGLE_ISSUER)
        .setAudience(GOOGLE_CLIENT_ID)
        .setSubject("social-sub")
        .setIssuedAt()
        .sign(idTokenKeys.privateKey);

      await expectAppException(
        verifier.verify({ provider: "google", idToken }),
        "INVALID_SOCIAL_TOKEN",
        HttpStatus.UNAUTHORIZED,
      );
    });

    it("알 수 없는 crit 헤더가 있으면 INVALID_SOCIAL_TOKEN", async () => {
      mockFetch(() => jwksResponse());
      const verifier = createVerifier();
      const idToken = await new SignJWT({})
        .setProtectedHeader({ alg: "RS256", kid: KID, crit: ["x"], x: 1 })
        .setIssuer(GOOGLE_ISSUER)
        .setAudience(GOOGLE_CLIENT_ID)
        .setSubject("social-sub")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(idTokenKeys.privateKey, { crit: { x: true } });

      await expectAppException(
        verifier.verify({ provider: "google", idToken }),
        "INVALID_SOCIAL_TOKEN",
        HttpStatus.UNAUTHORIZED,
      );
    });

    it("다른 앱의 aud면 거절한다", async () => {
      mockFetch(() => jwksResponse());
      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: GOOGLE_ISSUER,
        audience: "another-client",
      });

      await expectAppException(
        verifier.verify({ provider: "google", idToken }),
        "INVALID_SOCIAL_TOKEN",
        HttpStatus.UNAUTHORIZED,
      );
    });

    it("다른 발급자의 iss면 거절한다", async () => {
      mockFetch(() => jwksResponse());
      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: "https://evil.example",
        audience: GOOGLE_CLIENT_ID,
      });

      await expectAppException(
        verifier.verify({ provider: "google", idToken }),
        "INVALID_SOCIAL_TOKEN",
        HttpStatus.UNAUTHORIZED,
      );
    });

    it("서명이 JWKS와 맞지 않으면 거절한다", async () => {
      mockFetch(() => jwksResponse());
      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: GOOGLE_ISSUER,
        audience: GOOGLE_CLIENT_ID,
        privateKey: otherIdTokenKeys.privateKey,
      });

      await expectAppException(
        verifier.verify({ provider: "google", idToken }),
        "INVALID_SOCIAL_TOKEN",
        HttpStatus.UNAUTHORIZED,
      );
    });

    it("JWKS를 받지 못하면 PROVIDER_UNAVAILABLE", async () => {
      mockFetch(() => new Response(null, { status: 500 }));
      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: GOOGLE_ISSUER,
        audience: GOOGLE_CLIENT_ID,
      });

      await expectAppException(
        verifier.verify({ provider: "google", idToken }),
        "PROVIDER_UNAVAILABLE",
        HttpStatus.BAD_GATEWAY,
      );
    });

    it("JWKS 요청이 타임아웃되면 PROVIDER_UNAVAILABLE", async () => {
      mockFetch(() => {
        throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      });
      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: GOOGLE_ISSUER,
        audience: GOOGLE_CLIENT_ID,
      });

      await expectAppException(
        verifier.verify({ provider: "google", idToken }),
        "PROVIDER_UNAVAILABLE",
        HttpStatus.BAD_GATEWAY,
      );
    });

    it("클라이언트 ID가 설정되지 않으면 PROVIDER_UNAVAILABLE", async () => {
      const verifier = createVerifier({ GOOGLE_CLIENT_IDS: undefined });
      const idToken = await signIdToken({
        issuer: GOOGLE_ISSUER,
        audience: GOOGLE_CLIENT_ID,
      });

      await expectAppException(
        verifier.verify({ provider: "google", idToken }),
        "PROVIDER_UNAVAILABLE",
        HttpStatus.BAD_GATEWAY,
      );
    });
  });

  describe("Kakao", () => {
    it("네이티브 앱 키를 aud로 검증한다", async () => {
      mockFetch((url) => {
        expect(url).toBe(KAKAO_JWKS_URL);
        return jwksResponse();
      });
      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: KAKAO_ISSUER,
        audience: KAKAO_NATIVE_APP_KEY,
        subject: "kakao-sub",
      });

      await expect(
        verifier.verify({ provider: "kakao", idToken }),
      ).resolves.toEqual({
        provider: "kakao",
        sub: "kakao-sub",
      });
    });
  });

  describe("Apple", () => {
    it("ID 토큰을 검증하고 코드를 refresh 토큰으로 교환한다", async () => {
      const idToken = await signIdToken({
        issuer: APPLE_ISSUER,
        audience: APPLE_BUNDLE_ID,
        subject: "apple-sub",
      });
      mockFetch(async (url, init) => {
        if (url === APPLE_JWKS_URL) {
          return jwksResponse();
        }

        if (url === APPLE_TOKEN_URL) {
          const params = new URLSearchParams(String(init?.body));
          expect(params.get("grant_type")).toBe("authorization_code");
          expect(params.get("code")).toBe("apple-code");
          expect(params.get("client_id")).toBe(APPLE_BUNDLE_ID);

          const clientSecret = params.get("client_secret") ?? "";
          const { protectedHeader } = await jwtVerify(
            clientSecret,
            appleClientKeys.publicKey,
            {
              issuer: APPLE_TEAM_ID,
              audience: APPLE_AUDIENCE,
              subject: APPLE_BUNDLE_ID,
              algorithms: ["ES256"],
            },
          );
          expect(protectedHeader.kid).toBe(APPLE_KEY_ID);

          return new Response(
            JSON.stringify({
              refresh_token: "apple-refresh-token",
              id_token: idToken,
            }),
            { headers: { "content-type": "application/json" } },
          );
        }

        throw new Error(`unexpected fetch: ${url}`);
      });

      const verifier = createVerifier();

      await expect(
        verifier.verify({
          provider: "apple",
          idToken,
          authorizationCode: "apple-code",
        }),
      ).resolves.toEqual({
        provider: "apple",
        sub: "apple-sub",
        appleRefreshToken: "apple-refresh-token",
        appleClientId: APPLE_BUNDLE_ID,
      });
    });

    it("authorizationCode가 없으면 거절한다", async () => {
      mockFetch(() => jwksResponse());
      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: APPLE_ISSUER,
        audience: APPLE_BUNDLE_ID,
      });

      await expectAppException(
        verifier.verify({ provider: "apple", idToken }),
        "INVALID_SOCIAL_TOKEN",
        HttpStatus.UNAUTHORIZED,
      );
    });

    it("만료·재사용된 코드는 INVALID_SOCIAL_TOKEN", async () => {
      mockFetch((url) => {
        if (url === APPLE_JWKS_URL) {
          return jwksResponse();
        }

        return new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      });

      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: APPLE_ISSUER,
        audience: APPLE_BUNDLE_ID,
      });

      await expectAppException(
        verifier.verify({
          provider: "apple",
          idToken,
          authorizationCode: "expired-code",
        }),
        "INVALID_SOCIAL_TOKEN",
        HttpStatus.UNAUTHORIZED,
      );
    });

    it("코드 교환 중 제공자 장애는 PROVIDER_UNAVAILABLE", async () => {
      mockFetch((url) => {
        if (url === APPLE_JWKS_URL) {
          return jwksResponse();
        }

        return new Response(null, { status: 503 });
      });

      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: APPLE_ISSUER,
        audience: APPLE_BUNDLE_ID,
      });

      await expectAppException(
        verifier.verify({
          provider: "apple",
          idToken,
          authorizationCode: "apple-code",
        }),
        "PROVIDER_UNAVAILABLE",
        HttpStatus.BAD_GATEWAY,
      );
    });

    it("여러 번들 중 토큰 aud와 맞는 클라이언트로 교환한다", async () => {
      const idToken = await signIdToken({
        issuer: APPLE_ISSUER,
        audience: APPLE_BUNDLE_ID,
        subject: "apple-sub",
      });
      mockFetch((url, init) => {
        if (url === APPLE_JWKS_URL) {
          return jwksResponse();
        }

        if (url === APPLE_TOKEN_URL) {
          const params = new URLSearchParams(String(init?.body));
          expect(params.get("client_id")).toBe(APPLE_BUNDLE_ID);

          return new Response(
            JSON.stringify({
              refresh_token: "apple-refresh-token",
              id_token: idToken,
            }),
            { headers: { "content-type": "application/json" } },
          );
        }

        throw new Error(`unexpected fetch: ${url}`);
      });

      const verifier = createVerifier({
        IOS_BUNDLE_IDS: `com.other.app, ${APPLE_BUNDLE_ID}`,
      });

      await expect(
        verifier.verify({
          provider: "apple",
          idToken,
          authorizationCode: "apple-code",
        }),
      ).resolves.toEqual({
        provider: "apple",
        sub: "apple-sub",
        appleRefreshToken: "apple-refresh-token",
        appleClientId: APPLE_BUNDLE_ID,
      });
    });

    it("코드 교환이 invalid_client면 PROVIDER_UNAVAILABLE", async () => {
      mockFetch((url) => {
        if (url === APPLE_JWKS_URL) {
          return jwksResponse();
        }

        return new Response(JSON.stringify({ error: "invalid_client" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      });

      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: APPLE_ISSUER,
        audience: APPLE_BUNDLE_ID,
      });

      await expectAppException(
        verifier.verify({
          provider: "apple",
          idToken,
          authorizationCode: "apple-code",
        }),
        "PROVIDER_UNAVAILABLE",
        HttpStatus.BAD_GATEWAY,
      );
    });

    it("응답 id_token의 sub가 다르면 INVALID_SOCIAL_TOKEN", async () => {
      const otherIdToken = await signIdToken({
        issuer: APPLE_ISSUER,
        audience: APPLE_BUNDLE_ID,
        subject: "other-sub",
      });
      mockFetch((url) => {
        if (url === APPLE_JWKS_URL) {
          return jwksResponse();
        }

        return new Response(
          JSON.stringify({
            refresh_token: "apple-refresh-token",
            id_token: otherIdToken,
          }),
          { headers: { "content-type": "application/json" } },
        );
      });

      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: APPLE_ISSUER,
        audience: APPLE_BUNDLE_ID,
        subject: "apple-sub",
      });

      await expectAppException(
        verifier.verify({
          provider: "apple",
          idToken,
          authorizationCode: "apple-code",
        }),
        "INVALID_SOCIAL_TOKEN",
        HttpStatus.UNAUTHORIZED,
      );
    });

    it("응답에 id_token이 없으면 PROVIDER_UNAVAILABLE", async () => {
      mockFetch((url) => {
        if (url === APPLE_JWKS_URL) {
          return jwksResponse();
        }

        return new Response(
          JSON.stringify({ refresh_token: "apple-refresh-token" }),
          { headers: { "content-type": "application/json" } },
        );
      });

      const verifier = createVerifier();
      const idToken = await signIdToken({
        issuer: APPLE_ISSUER,
        audience: APPLE_BUNDLE_ID,
      });

      await expectAppException(
        verifier.verify({
          provider: "apple",
          idToken,
          authorizationCode: "apple-code",
        }),
        "PROVIDER_UNAVAILABLE",
        HttpStatus.BAD_GATEWAY,
      );
    });
  });

  describe("revokeApple", () => {
    it("저장된 refresh 토큰과 client id로 폐기한다", async () => {
      mockFetch((url, init) => {
        expect(url).toBe(APPLE_REVOKE_URL);
        const params = new URLSearchParams(String(init?.body));
        expect(params.get("token")).toBe("apple-refresh-token");
        expect(params.get("token_type_hint")).toBe("refresh_token");
        expect(params.get("client_id")).toBe(APPLE_BUNDLE_ID);

        return new Response(null, { status: 200 });
      });

      await expect(
        createVerifier().revokeApple("apple-refresh-token", APPLE_BUNDLE_ID),
      ).resolves.toBeUndefined();
    });

    it("invalid_grant는 폐기 실패로 보고 PROVIDER_UNAVAILABLE", async () => {
      mockFetch(
        () =>
          new Response(JSON.stringify({ error: "invalid_grant" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
      );

      await expectAppException(
        createVerifier().revokeApple("already-revoked", APPLE_BUNDLE_ID),
        "PROVIDER_UNAVAILABLE",
        HttpStatus.BAD_GATEWAY,
      );
    });

    it("제공자 장애는 PROVIDER_UNAVAILABLE", async () => {
      mockFetch(() => new Response(null, { status: 500 }));

      await expectAppException(
        createVerifier().revokeApple("apple-refresh-token", APPLE_BUNDLE_ID),
        "PROVIDER_UNAVAILABLE",
        HttpStatus.BAD_GATEWAY,
      );
    });

    it("클라이언트 인증 실패(invalid_client)는 PROVIDER_UNAVAILABLE", async () => {
      mockFetch(
        () =>
          new Response(JSON.stringify({ error: "invalid_client" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
      );

      await expectAppException(
        createVerifier().revokeApple("apple-refresh-token", APPLE_BUNDLE_ID),
        "PROVIDER_UNAVAILABLE",
        HttpStatus.BAD_GATEWAY,
      );
    });
  });
});
