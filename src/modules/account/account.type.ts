import type { DatabaseService } from "../../infrastructures/db/database.service";

export type TokenPair = {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
};

export type LoginGuest = { uid: string; sid: string };
export type SessionSource = "legacy" | "new" | { sid: string };

export type SessionTransaction = Parameters<
  Parameters<DatabaseService["db"]["transaction"]>[0]
>[0];
