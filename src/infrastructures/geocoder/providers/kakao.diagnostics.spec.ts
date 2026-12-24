import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AppException } from "../../../common/exceptions/app.exception";
import { serializeLogError } from "../../../common/logging/error-serializer";
import type { Env } from "../../../config/env.schema";
import { GeocoderService } from "../geocoder.service";
import { KakaoProvider } from "./kakao.provider";

const query = {
  placeName: "메밀꽃",
  areaName: "부천 역곡",
  areaType: "region" as const,
};

describe("Kakao failure diagnostics", () => {
  const provider = new KakaoProvider(
    new ConfigService<Env>({ KAKAO_REST_API_KEY: "test-api-key" }),
  );
  function setup() {
    return {
      fetchSpy: spyOn(globalThis, "fetch"),
      warnSpy: spyOn(Logger.prototype, "warn").mockImplementation(
        () => undefined,
      ),
    };
  }

  afterEach(() => {
    mock.restore();
  });

  it("통신 오류의 원본 cause와 검색 맥락을 보존한다", async () => {
    const { fetchSpy, warnSpy } = setup();
    const cause = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("getaddrinfo failed"), {
        code: "ENOTFOUND",
      }),
    });
    fetchSpy.mockRejectedValueOnce(cause);

    const error = await provider.search(query).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(AppException);
    expect(error).toMatchObject({ errorCode: "KAKAO_REQUEST_FAILED", cause });
    expect(error).toMatchObject({
      diagnostics: {
        endpoint: "/v2/local/search/keyword.json",
        query: "부천 역곡 메밀꽃",
        durationMs: expect.any(Number),
        timeoutMs: 5000,
        timedOut: false,
      },
    });
    expect(warnSpy).not.toHaveBeenCalled();
    fetchSpy.mockRejectedValueOnce(cause);
    await expect(
      new GeocoderService([provider]).searchAll(query),
    ).rejects.toBeInstanceOf(AppException);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "kakao",
        endpoint: "/v2/local/search/keyword.json",
        err: expect.objectContaining({ cause }),
      }),
      "Geocoder provider failed",
    );
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain("test-api-key");
  });

  it("타임아웃을 일반 연결 실패와 구분해 기록한다", async () => {
    const { fetchSpy, warnSpy } = setup();
    const cause = new DOMException("request timed out", "TimeoutError");
    const timeoutSpy = spyOn(AbortSignal, "timeout").mockReturnValueOnce(
      AbortSignal.abort(cause),
    );
    fetchSpy.mockRejectedValueOnce(cause);

    try {
      const error = await provider
        .search(query)
        .catch((error: unknown) => error);

      expect(error).toMatchObject({ cause });
      expect(error).toMatchObject({
        diagnostics: { timedOut: true, timeoutMs: 5000 },
      });
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it.each([
    400, 429, 503,
  ])("HTTP %i를 기록하고 재시도 정책을 유지한다", async (status) => {
    const { fetchSpy, warnSpy } = setup();
    fetchSpy.mockResolvedValueOnce(
      Response.json({ error: "upstream" }, { status }),
    );

    const error = await provider.search(query).catch((error: unknown) => error);

    expect(error).toMatchObject({ retryable: status === 429 || status >= 500 });
    expect(error).toMatchObject({
      diagnostics: { httpStatus: status, timedOut: false },
    });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("JSON 디코딩 실패 유형과 응답 상태를 보존하고 원문은 제외한다", async () => {
    const { fetchSpy, warnSpy } = setup();
    fetchSpy.mockResolvedValueOnce(new Response("SECRET_RESPONSE_PAYLOAD"));

    const error = await provider.search(query).catch((error: unknown) => error);

    if (
      !(error instanceof AppException) ||
      !(error.cause instanceof SyntaxError)
    )
      throw error;
    expect(error.errorCode).toBe("KAKAO_RESPONSE_INVALID");
    expect(error.retryable).toBe(false);
    expect(error.cause.message).toBe("Invalid Kakao JSON");
    expect(error).toMatchObject({ diagnostics: { httpStatus: 200 } });
    expect(JSON.stringify(serializeLogError(error))).not.toContain(
      "SECRET_RESPONSE_PAYLOAD",
    );
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("주소 조회가 실패해 키워드 검색으로 폴백해도 실패 맥락을 남긴다", async () => {
    const { fetchSpy, warnSpy } = setup();
    const cause = new TypeError("connection reset");
    fetchSpy
      .mockRejectedValueOnce(cause)
      .mockResolvedValueOnce(Response.json({ documents: [] }));

    const result = await provider.search({ ...query, areaType: "address" });

    expect(result).toEqual([]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: "/v2/local/search/address.json",
        query: query.areaName,
        err: expect.objectContaining({ cause }),
        areaName: query.areaName,
        fallback: "keyword",
      }),
      expect.any(String),
    );
  });
  it("스키마 오류에는 필드 경로만 남기고 응답의 실제 값은 남기지 않는다", async () => {
    const { fetchSpy, warnSpy } = setup();
    fetchSpy.mockResolvedValueOnce(
      Response.json({ documents: "SECRET_RESPONSE_PAYLOAD" }),
    );
    const failure = await provider
      .search(query)
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      errorCode: "KAKAO_RESPONSE_INVALID",
      cause: { fieldPaths: ["documents"] },
      diagnostics: {
        httpStatus: 200,
        endpoint: "/v2/local/search/keyword.json",
      },
    });
    expect(JSON.stringify(serializeLogError(failure))).not.toContain(
      "SECRET_RESPONSE_PAYLOAD",
    );
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
