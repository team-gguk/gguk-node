import { describe, expect, it } from "bun:test";
import { SignJWT, UnsecuredJWT } from "jose";
import {
  ACCESS_TOKEN_ISSUER,
  AccessTokenService,
} from "./access-token.service";
import type { FirebaseTokenVerifier } from "./firebase-token-verifier";
import { MigratingTokenVerifier } from "./migrating-token-verifier";

const SECRET = "s".repeat(32);
const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const claims = { uid: "user-1", sid: SESSION_ID };
const service = new AccessTokenService({
  getOrThrow: () => SECRET,
} as never);

function customToken({
  alg = "HS256",
  secret = SECRET,
  iss = ACCESS_TOKEN_ISSUER,
  payload = { sid: SESSION_ID } as Record<string, unknown>,
} = {}) {
  return new SignJWT(payload)
    .setProtectedHeader({ alg })
    .setIssuer(iss)
    .setSubject("user-1")
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(secret));
}

describe("AccessTokenService", () => {
  it("서명한 토큰을 검증하고, 같은 시각이면 같은 토큰을 만든다", async () => {
    const now = new Date();
    const { token, expiresAt } = await service.sign(claims, now);

    expect(await service.verify(token)).toEqual(claims);
    expect((await service.sign(claims, now)).token).toBe(token);
    expect(expiresAt.getTime() / 1000).toBe(
      Math.floor(now.getTime() / 1000) + 1800,
    );
  });

  it("만료된 토큰은 TOKEN_EXPIRED", async () => {
    const { token } = await service.sign(claims, new Date(0));

    await expect(service.verify(token)).rejects.toMatchObject({
      errorCode: "TOKEN_EXPIRED",
    });
  });

  it.each([
    ["다른 키", () => customToken({ secret: "x".repeat(32) })],
    ["다른 발급자", () => customToken({ iss: "other" })],
    ["다른 알고리즘", () => customToken({ alg: "HS512" })],
    ["sid 없음", () => customToken({ payload: {} })],
    [
      "서명 없음",
      () =>
        new UnsecuredJWT({ sid: SESSION_ID })
          .setIssuer(ACCESS_TOKEN_ISSUER)
          .setSubject("user-1")
          .setExpirationTime("1h")
          .encode(),
    ],
    ["JWT가 아님", () => "broken"],
  ])("%s: UNAUTHORIZED", async (_name, makeToken) => {
    await expect(service.verify(await makeToken())).rejects.toMatchObject({
      errorCode: "UNAUTHORIZED",
    });
  });
});

describe("MigratingTokenVerifier", () => {
  const verifier = new MigratingTokenVerifier(service, {
    verify: async () => ({ uid: "firebase-uid" }),
  } as unknown as FirebaseTokenVerifier);

  it("꾹 토큰은 꾹 검증기로 보낸다", async () => {
    const { token } = await service.sign(claims, new Date());
    expect(await verifier.verify(token)).toEqual(claims);
  });

  it("위조된 꾹 토큰을 Firebase 검증기로 넘기지 않는다", async () => {
    const token = await customToken({ secret: "x".repeat(32) });
    await expect(verifier.verify(token)).rejects.toMatchObject({
      errorCode: "UNAUTHORIZED",
    });
  });

  it("그 밖의 토큰은 Firebase 검증기로 보낸다", async () => {
    for (const token of ["not-a-jwt", await customToken({ iss: "firebase" })]) {
      expect(await verifier.verify(token)).toEqual({ uid: "firebase-uid" });
    }
  });
});
