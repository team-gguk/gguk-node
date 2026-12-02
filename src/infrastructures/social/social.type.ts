export type SocialProvider = "google" | "apple" | "kakao";

export type SocialCredentialInput = {
  provider: SocialProvider;
  idToken: string;
  // Apple만 보낸다.
  authorizationCode?: string;
};

export type VerifiedIdentity = {
  provider: SocialProvider;
  // 제공자 안의 사용자 식별자. 이메일 등 다른 클레임은 쓰지 않는다.
  sub: string;
  // Apple만 authorizationCode를 교환해 받은 refresh 토큰을 돌려준다.
  appleRefreshToken?: string;
  // Apple만 해당 refresh 토큰을 발급한 클라이언트(번들 ID). revokeApple에 그대로 넘긴다.
  appleClientId?: string;
};
