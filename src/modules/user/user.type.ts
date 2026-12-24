import type { IdentityProvider } from "../account/account.dto";
import type { UserAvatar } from "./user.schema";

export type UserProfileRow = {
  id: string;
  nickname: string;
  avatar: UserAvatar | null;
  createdAt: Date;
};

/** 구버전 앱은 세션 ID 대신 인증 시점의 프로필 ID로 계정 변경을 확인한다. */
export type PushTokenTarget =
  | { authUid: string; sid: string }
  | { authUid: string; legacyUserId: string };

export type PushTokenInput = {
  token: string;
  appVersion?: string;
  platform?: "ios" | "android";
};

export type CreateUserInput = {
  authUid: string;
  nickname: string;
  avatar: UserAvatar;
};

export type PersonalRoomInput = {
  name: string;
  color: string;
};

export type UpdateProfileInput = {
  nickname?: string;
  avatar?: UserAvatar;
};

export type UserProfileResponse = UserProfileRow & {
  identities: { provider: IdentityProvider; linkedAt: Date }[];
};
