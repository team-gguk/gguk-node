/** 검증된 토큰에서 뽑아낸 인증 주체. */
export type VerifiedToken = {
  /** `users.auth_uid`. 꾹 토큰의 sub이거나 구버전 앱의 Firebase uid다. */
  uid: string;
  /** 꾹 세션 ID. Firebase 토큰에는 없다. */
  sid?: string;
};
