import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Env } from "../../config/env.schema";
import { OG_IMAGE_PATH } from "../../config/static-assets";

/**
 * 초대 링크(유니버설 링크 / App Links)에 필요한 앱 식별자 모음.
 *
 * 값의 출처가 전부 앱팀이라 env로 받는다. 어느 값이 어디서 오는지는
 * env.schema.ts의 각 항목 주석에 적어 두었다.
 *
 * 아직 받지 못한 값이 있으면 해당 플랫폼의 `.well-known` 응답이 404가 된다.
 * 그 상태의 도메인은 "이 앱을 아직 인정하지 않는다"는 뜻이라 OS 동작과도 일치한다.
 */
@Injectable()
export class AppLinkConfig {
  constructor(private readonly configService: ConfigService<Env, true>) {}

  /** 초대 링크가 올라가는 웹 오리진. 예: https://gguk.org */
  get webOrigin(): string {
    return this.configService.get("APP_WEB_ORIGIN", { infer: true });
  }

  /**
   * AASA의 appIDs에 들어갈 `{TeamID}.{BundleID}` 목록.
   * dev/staging 번들이 따로 있으면 전부 포함해야 그 빌드에서도 링크가 열린다.
   *
   * 앱 이전 전의 Team ID(IOS_LEGACY_TEAM_IDS)도 함께 싣는다. 예전 팀으로 서명된 설치본은
   * 업데이트 전까지 예전 접두사로 남아서, 빠뜨리면 그 설치본에서만 링크가 조용히 열리지 않는다.
   * 현재 팀을 앞에 둔다.
   */
  get appleAppIds(): string[] {
    const teamId = this.configService.get("IOS_TEAM_ID", { infer: true });
    const bundleIds = this.configService.get("IOS_BUNDLE_IDS", { infer: true });
    if (!teamId || !bundleIds) return [];

    const legacyTeamIds = this.list(
      this.configService.get("IOS_LEGACY_TEAM_IDS", { infer: true }),
    );
    const teamIds = [...new Set([teamId, ...legacyTeamIds])];
    const bundles = this.list(bundleIds);

    return teamIds.flatMap((id) => bundles.map((bundle) => `${id}.${bundle}`));
  }

  private list(raw: string | undefined): string[] {
    if (!raw) return [];

    return raw
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
  }

  /** Android 패키지명. assetlinks.json과 intent:// 링크의 package= 양쪽에 쓴다. */
  get androidPackageName(): string | undefined {
    return this.configService.get("ANDROID_PACKAGE_NAME", { infer: true });
  }

  /**
   * assetlinks.json에 넣을 (패키지, 지문) 쌍 목록.
   *
   * Digital Asset Links는 한 엔트리에 패키지를 하나만 담는다. 디버그 빌드의
   * applicationId가 배포와 다르면 지문을 배포 엔트리에 더하는 것으로는 부족하고,
   * 패키지별로 엔트리가 따로 있어야 그 빌드의 App Links가 검증된다.
   */
  get androidAppLinks(): { packageName: string; fingerprints: string[] }[] {
    const candidates = [
      {
        packageName: this.androidPackageName,
        fingerprints: this.fingerprints("ANDROID_SHA256_FINGERPRINTS"),
      },
      {
        packageName: this.configService.get("ANDROID_DEBUG_PACKAGE_NAME", {
          infer: true,
        }),
        fingerprints: this.fingerprints("ANDROID_DEBUG_SHA256_FINGERPRINTS"),
      },
    ];

    return candidates.filter(
      (
        candidate,
      ): candidate is { packageName: string; fingerprints: string[] } =>
        candidate.packageName !== undefined &&
        candidate.fingerprints.length > 0,
    );
  }

  private fingerprints(
    key: "ANDROID_SHA256_FINGERPRINTS" | "ANDROID_DEBUG_SHA256_FINGERPRINTS",
  ): string[] {
    const raw = this.configService.get(key, { infer: true });
    if (!raw) return [];

    return raw
      .split(",")
      .map((fingerprint) => fingerprint.trim().toUpperCase())
      .filter(Boolean);
  }

  /** iOS 커스텀 스킴. 인앱 브라우저에서 "앱에서 열기"를 실행하는 유일한 수단이다. */
  get iosScheme(): string {
    return this.configService.get("IOS_URL_SCHEME", { infer: true });
  }

  /**
   * 공유 카드 이미지 URL.
   *
   * 배너를 public/img에 두고 우리가 서빙하므로 env로 받지 않는다. 파일을 바꾸면
   * URL이 따라오고, 배포할 때 시크릿을 함께 고칠 일도 없다.
   */
  get ogImageUrl(): string {
    return `${this.webOrigin}${OG_IMAGE_PATH}`;
  }

  /** App Store 숫자 ID. 스토어 링크 조립에 쓴다. */
  get appStoreId(): string | undefined {
    return this.configService.get("IOS_APP_STORE_ID", { infer: true });
  }

  /** iOS 식별자가 준비됐는지. 준비 안 됐으면 `.well-known`을 내보내지 않는다. */
  get hasApple(): boolean {
    return this.appleAppIds.length > 0;
  }
}
