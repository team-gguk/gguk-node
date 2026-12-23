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
  it("명시한 앱 ID에 로그인용 번들을 추가하지 않는다", () => {
    const config = createConfig({
      IOS_AASA_APP_IDS: "TEAM000002.com.example.old-app",
      IOS_TEAM_ID: "TEAM000001",
      IOS_BUNDLE_IDS: "com.example.app,com.example.dev",
    });

    expect(config.appleAppIds).toEqual(["TEAM000002.com.example.old-app"]);
  });

  it("로그인 설정 없이도 공백과 중복을 제거하고 지정한 순서를 유지한다", () => {
    const config = createConfig({
      IOS_AASA_APP_IDS:
        "TEAM000001.com.example.app, TEAM000002.com.example.old-app, TEAM000001.com.example.app",
    });

    expect(config.appleAppIds).toEqual([
      "TEAM000001.com.example.app",
      "TEAM000002.com.example.old-app",
    ]);
  });

  it("목록을 생략하면 기존 방식으로 번들별 앱 ID를 생성한다", () => {
    const config = createConfig({
      IOS_TEAM_ID: "TEAM000001",
      IOS_BUNDLE_IDS: "com.example.app, com.example.dev",
    });

    expect(config.appleAppIds).toEqual([
      "TEAM000001.com.example.app",
      "TEAM000001.com.example.dev",
    ]);
  });

  it("앱 식별자가 없으면 AASA를 제공하지 않는다", () => {
    expect(createConfig({}).appleAppIds).toEqual([]);
  });
});

it("Android 지문의 빈 항목을 건너뛰고 대문자로 정규화한다", () => {
  const config = createConfig({
    ANDROID_PACKAGE_NAME: "com.example.app",
    ANDROID_SHA256_FINGERPRINTS: "ab:cd, , ef:01",
  });

  expect(config.androidAppLinks).toEqual([
    { packageName: "com.example.app", fingerprints: ["AB:CD", "EF:01"] },
  ]);
});
