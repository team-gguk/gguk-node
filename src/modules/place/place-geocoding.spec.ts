import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { Logger, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { defaultStackParser, type ErrorEvent, NodeClient } from "@sentry/bun";
import type { Env } from "../../config/env.schema";
import { createSentryOptions } from "../../config/sentry.config";
import { GeocoderService } from "../../infrastructures/geocoder/geocoder.service";
import { KakaoProvider } from "../../infrastructures/geocoder/providers/kakao.provider";
import { geocodePlaceQueries } from "./place-geocoding";

const query = {
  place_name: "메밀꽃",
  area_name: "부천 역곡",
  area_type: "region" as const,
  relation: "방문",
};

describe("Place geocoding diagnostics", () => {
  afterEach(() => mock.restore());

  it("Sentry 이벤트에 지도 제공자 실패와 원본 네트워크 예외까지 전달한다", async () => {
    const config = new ConfigService<Env>({
      KAKAO_REST_API_KEY: "test-api-key",
    });
    const googleFailure = new Error("google down");
    const geocoder = new GeocoderService([
      new KakaoProvider(config),
      {
        name: "google",
        search: async () => {
          throw googleFailure;
        },
      },
    ]);
    const cause = Object.assign(new Error("getaddrinfo failed"), {
      code: "ENOTFOUND",
    });
    spyOn(globalThis, "fetch").mockRejectedValueOnce(
      new TypeError("fetch failed", { cause }),
    );
    const warnSpy = spyOn(Logger.prototype, "warn").mockImplementation(
      () => undefined,
    );

    const failure = await geocodePlaceQueries([query], geocoder).catch(
      (error: unknown) => error,
    );
    const wrapper = new ServiceUnavailableException("retry", {
      cause: failure,
    });
    const options = createSentryOptions({
      SENTRY_DSN: "https://public@example.ingest.sentry.io/1",
    });
    const integrations = options?.integrations;
    const configuredIntegrations = Array.isArray(integrations)
      ? integrations
      : [];
    const client = new NodeClient({
      ...options,
      integrations: configuredIntegrations,
      stackParser: defaultStackParser,
      transport: () => ({ send: async () => ({}), flush: async () => true }),
    });
    const event: ErrorEvent = {
      type: undefined,
      exception: { values: [{ type: wrapper.name, value: wrapper.message }] },
    };
    const linkedErrors = configuredIntegrations[0];
    expect(linkedErrors?.preprocessEvent).toBeDefined();
    await linkedErrors?.preprocessEvent?.(
      event,
      { originalException: wrapper },
      client,
    );

    expect(event.exception?.values?.map((value) => value.value)).toEqual(
      expect.arrayContaining([
        cause.message,
        "fetch failed",
        "카카오 장소 검색 요청에 실패했습니다.",
        googleFailure.message,
        "장소 검색이 모두 실패했습니다.",
      ]),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "kakao",
        placeName: query.place_name,
        areaName: query.area_name,
        areaType: query.area_type,
        err: expect.objectContaining({ cause: expect.any(TypeError) }),
      }),
      expect.any(String),
    );
    expect(failure).toMatchObject({
      errorCode: "GEOCODER_ALL_FAILED",
      retryable: true,
      cause: expect.any(AggregateError),
    });
  });

  it.each([
    [400, 403, false],
    [400, 429, true],
    [403, 500, true],
  ] as const)("카카오 %i, %i 실패의 재시도 여부를 집계한다", async (first, second, retryable) => {
    spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: first }))
      .mockResolvedValueOnce(new Response(null, { status: second }));
    const geocoder = new GeocoderService([
      new KakaoProvider(new ConfigService<Env>({ KAKAO_REST_API_KEY: "test" })),
    ]);

    await expect(
      geocodePlaceQueries([query, query], geocoder),
    ).rejects.toMatchObject({
      errorCode: "GEOCODER_ALL_FAILED",
      retryable,
      cause: {
        errors: [
          expect.objectContaining({ retryable: false }),
          expect.objectContaining({ retryable }),
        ],
      },
    });
  });

  it("빈 쿼리와 결과 0건은 오류로 처리하지 않는다", async () => {
    const geocoder = new GeocoderService([
      { name: "kakao", search: async () => [] },
    ]);

    expect(await geocodePlaceQueries([], geocoder)).toEqual([]);
    expect(await geocodePlaceQueries([query], geocoder)).toEqual([
      { status: "fulfilled", value: [] },
    ]);
  });
});
