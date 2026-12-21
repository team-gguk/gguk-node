import { describe, expect, it } from "bun:test";
import type { ConfigService } from "@nestjs/config";
import type { Env } from "../../config/env.schema";
import { AppLinkConfig } from "./app-link.config";

function createConfig(env: Partial<Env>) {
  const configService = {
    get: (key: keyof Env) => env[key],
  } as unknown as ConfigService<Env, true>;

  return new AppLinkConfig(configService);
}

describe("AppLinkConfig.appleAppIds", () => {
  it("Team ID와 Bundle ID를 이어 appID를 만든다", () => {
    const config = createConfig({
      IOS_TEAM_ID: "64JN25L784",
      IOS_BUNDLE_IDS: "com.mashup.teamMino, com.mashup.teamMino.dev",
    });

    expect(config.appleAppIds).toEqual([
      "64JN25L784.com.mashup.teamMino",
      "64JN25L784.com.mashup.teamMino.dev",
    ]);
  });

  it("이전 전 Team ID가 있으면 현재 팀 뒤에 함께 싣는다", () => {
    const config = createConfig({
      IOS_TEAM_ID: "64JN25L784",
      IOS_LEGACY_TEAM_IDS: "D2DRA3F792, ABCDE12345",
      IOS_BUNDLE_IDS: "com.mashup.teamMino",
    });

    expect(config.appleAppIds).toEqual([
      "64JN25L784.com.mashup.teamMino",
      "D2DRA3F792.com.mashup.teamMino",
      "ABCDE12345.com.mashup.teamMino",
    ]);
  });

  it("이전 전 Team ID가 현재 팀과 같으면 한 번만 싣는다", () => {
    const config = createConfig({
      IOS_TEAM_ID: "64JN25L784",
      IOS_LEGACY_TEAM_IDS: "64JN25L784",
      IOS_BUNDLE_IDS: "com.mashup.teamMino",
    });

    expect(config.appleAppIds).toEqual(["64JN25L784.com.mashup.teamMino"]);
  });

  it("현재 Team ID가 없으면 이전 전 Team ID만으로는 싣지 않는다", () => {
    const config = createConfig({
      IOS_LEGACY_TEAM_IDS: "D2DRA3F792",
      IOS_BUNDLE_IDS: "com.mashup.teamMino",
    });

    expect(config.appleAppIds).toEqual([]);
    expect(config.hasApple).toBe(false);
  });
});
