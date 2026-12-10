import type { IdentityProvider } from "../account/account.dto";
import type { UserAvatar } from "./user.schema";

export type UserProfileRow = {
  id: string;
  nickname: string;
  avatar: UserAvatar | null;
  createdAt: Date;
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
