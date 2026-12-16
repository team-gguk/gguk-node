import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AppException } from "../../../common/exceptions/app.exception";
import type { Env } from "../../../config/env.schema";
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
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        err: error,
        provider: "kakao",
        endpoint: "/v2/local/search/keyword.json",
        query: "부천 역곡 메밀꽃",
        durationMs: expect.any(Number),
        timeoutMs: 5000,
        timedOut: false,
      }),
      expect.any(String),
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
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ timedOut: true, timeoutMs: 5000 }),
        expect.any(String),
      );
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
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        err: error,
        httpStatus: status,
        timedOut: false,
      }),
      expect.any(String),
    );
  });

  it("JSON 디코딩 실패의 원본 예외와 응답 상태를 보존한다", async () => {
    const { fetchSpy, warnSpy } = setup();
    fetchSpy.mockResolvedValueOnce(new Response("not json"));

    const error = await provider.search(query).catch((error: unknown) => error);

    expect(error).toMatchObject({
      errorCode: "KAKAO_RESPONSE_INVALID",
      retryable: false,
      cause: expect.any(SyntaxError),
    });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ err: error, httpStatus: 200 }),
      expect.any(String),
    );
  });

  it("주소 조회가 실패해 키워드 검색으로 폴백해도 실패 맥락을 남긴다", async () => {
    const { fetchSpy, warnSpy } = setup();
    const debugSpy = spyOn(Logger.prototype, "debug").mockImplementation(
      () => undefined,
    );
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
      }),
      expect.any(String),
    );
    expect(debugSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        areaName: query.areaName,
        fallback: "keyword",
      }),
      expect.any(String),
    );
  });
});
