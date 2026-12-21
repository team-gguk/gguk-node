import { afterEach, describe, expect, it, jest } from "bun:test";
import { AppException } from "../../common/exceptions/app.exception";
import {
  extractInstagramShortcode,
  resolveInstagramPostUrl,
  shortcodeToMediaId,
} from "./instagram.util";

const originalFetch = globalThis.fetch;

describe("extractInstagramShortcode", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it.each([
    ["/p", "https://www.instagram.com/p/abc123/", "abc123"],
    ["/reel", "https://www.instagram.com/reel/abc123/", "abc123"],
    ["/reels", "https://www.instagram.com/reels/abc123/", "abc123"],
    ["/tv", "https://www.instagram.com/tv/abc123/", "abc123"],
  ])("지원 경로 %s에서 shortcode를 추출한다", (_label, url, expected) => {
    expect(extractInstagramShortcode(url)).toBe(expected);
  });

  it("www 없는 apex 호스트도 허용한다", () => {
    expect(extractInstagramShortcode("https://instagram.com/p/abc123/")).toBe(
      "abc123",
    );
  });

  it("허용된 서브도메인(예: m.instagram.com)도 허용한다", () => {
    expect(extractInstagramShortcode("https://m.instagram.com/p/abc123/")).toBe(
      "abc123",
    );
  });

  it("쿼리스트링과 해시가 붙어도 shortcode만 추출한다", () => {
    expect(
      extractInstagramShortcode(
        "https://www.instagram.com/p/abc123/?igsh=xyz#frag",
      ),
    ).toBe("abc123");
  });

  it("shortcode 대소문자를 보존한다", () => {
    expect(
      extractInstagramShortcode("https://www.instagram.com/p/AbC_1-2/"),
    ).toBe("AbC_1-2");
  });

  it.each([
    ["인스타가 아닌 호스트", "https://example.com/p/abc123"],
    [
      "경로에 instagram.com 문자열이 섞인 타 도메인",
      "https://evil.com/?x=instagram.com/p/abc123",
    ],
    [
      "instagram.com을 접미사로 위장한 호스트",
      "https://notinstagram.com/p/abc123",
    ],
    ["URL 형식이 아닌 값", "not-a-url"],
    ["shortcode 없는 프로필 URL", "https://www.instagram.com/some_user/"],
    ["경로가 없는 홈 URL", "https://www.instagram.com/"],
  ])("지원하지 않는 URL(%s)은 INVALID_INSTAGRAM_URL 400을 던진다", (_label, url) => {
    try {
      extractInstagramShortcode(url);
      throw new Error("should have thrown");
    } catch (error) {
      if (!(error instanceof AppException)) throw error;
      expect(error).toMatchObject({ errorCode: "INVALID_INSTAGRAM_URL" });
      expect(error.getStatus()).toBe(400);
    }
  });

  it("파싱 도중 네트워크 호출(fetch)을 하지 않는다", () => {
    let fetchCalls = 0;
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async (_input: RequestInfo | URL, _init?: RequestInit) => {
        fetchCalls += 1;
        return new Response("");
      },
    });

    extractInstagramShortcode("https://www.instagram.com/p/abc123/");
    try {
      extractInstagramShortcode("https://evil.com/p/abc123");
    } catch {
      // 무시 — 실패 경로에서도 fetch가 없어야 한다.
    }

    expect(fetchCalls).toBe(0);
  });
});

describe("resolveInstagramPostUrl", () => {
  it.each([
    [
      "www.instagram.com/share/G-ekKbghA",
      "/p/C8EEkozpDHO/?fqnt=tracking",
      "https://instagram.com/p/C8EEkozpDHO/",
    ],
    [
      "instagram.com/share/p/BALv9Ep4YH?igsh=tracking",
      "/p/DC2konOtSse/",
      "https://instagram.com/p/DC2konOtSse/",
    ],
    [
      "www.instagram.com/share/reel/_69O6RoGd",
      "/creator/reel/DB0YWyzPdcX/",
      "https://instagram.com/reel/DB0YWyzPdcX/",
    ],
    [
      "www.instagram.com/share/reels/token/",
      "/reels/abc123/",
      "https://instagram.com/reels/abc123/",
    ],
    [
      "www.instagram.com/share/tv/token!",
      "/tv/abc123/",
      "https://instagram.com/tv/abc123/",
    ],
    [
      "www.instagram.com/share/G-ekKbghA",
      "https://example.com/p/C8EEkozpDHO/",
      null,
    ],
    ["www.instagram.com/share/G-ekKbghA", "/stories/creator/123/", null],
  ])("%s 공유 링크의 302 목적지 %s를 검증한다", async (input, location, expected) => {
    const fetchMock = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { location } }),
      );
    try {
      const share = new URL(`https://${input}`);
      expect(await resolveInstagramPostUrl(share.href)).toBe(expected);
      share.hostname = "www.instagram.com";
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        share,
        expect.objectContaining({ redirect: "manual" }),
      );
    } finally {
      fetchMock.mockRestore();
    }
  });
  it("username이 포함된 reel 주소는 네트워크 조회 없이 정규화한다", async () => {
    const fetchMock = jest
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unexpected fetch"));
    try {
      expect(
        await resolveInstagramPostUrl(
          "https://www.instagram.com/lancehedrick/reel/Ddj3qyjN1c3/",
        ),
      ).toBe("https://instagram.com/reel/Ddj3qyjN1c3/");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fetchMock.mockRestore();
    }
  });
});

describe("shortcodeToMediaId", () => {
  it("shortcode를 64진수로 디코딩해 media_id를 만든다", () => {
    // 실제 게시글로 확인한 값. Number.MAX_SAFE_INTEGER를 넘으므로 BigInt 누산이 필요하다.
    expect(shortcodeToMediaId("DPJF4CjCSUY")).toBe("3731539607511704856");
    expect(shortcodeToMediaId("C7xCXAmsbZS")).toBe("3382495172422121042");
  });

  it("알파벳에 없는 문자가 섞이면 거부한다", () => {
    expect(() => shortcodeToMediaId("abc!")).toThrow(AppException);
  });
});
