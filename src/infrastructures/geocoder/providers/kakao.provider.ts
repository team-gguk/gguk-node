import { HttpStatus, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as v from "valibot";
import { AppException } from "../../../common/exceptions/app.exception";
import type { Env } from "../../../config/env.schema";
import type {
  Coordinate,
  GeoCandidate,
  GeocoderProvider,
  GeoQuery,
} from "../geocoder.type";
import { GeocoderRequestException } from "../geocoder-request.exception";
import {
  type KakaoAddressDocument,
  type KakaoKeywordDocument,
  kakaoAddressSearchResponseSchema,
  kakaoKeywordSearchResponseSchema,
} from "./kakao.type";

const KAKAO_ADDRESS_SEARCH_URL =
  "https://dapi.kakao.com/v2/local/search/address.json";
const KAKAO_KEYWORD_SEARCH_URL =
  "https://dapi.kakao.com/v2/local/search/keyword.json";
const KAKAO_SEARCH_SIZE = "15";
const KAKAO_ADDRESS_BIAS_RADIUS = "1000";
const KAKAO_REQUEST_TIMEOUT_MS = 5000;

@Injectable()
export class KakaoProvider implements GeocoderProvider {
  private readonly logger = new Logger(KakaoProvider.name);
  readonly name = "kakao" as const;

  constructor(private readonly configService: ConfigService<Env>) {}

  async search(query: GeoQuery): Promise<GeoCandidate[]> {
    const apiKey = this.configService.getOrThrow("KAKAO_REST_API_KEY", {
      infer: true,
    });

    if (query.areaType === "address") {
      const addressCoordinate = await this.resolveAddressCoordinate(
        query.areaName,
        apiKey,
      );
      if (addressCoordinate) {
        const biased = await this.searchKeyword(
          this.createAddressBiasedKeywordSearchUrl(query, addressCoordinate),
          apiKey,
        );
        // biased(1km) 결과가 있으면 사용하고, 0건이면 아래 areaName + placeName 검색으로 fallback
        if (biased.length > 0) {
          return biased;
        }
      }
    }

    return this.searchKeyword(this.createKeywordSearchUrl(query), apiKey);
  }

  private async searchKeyword(
    url: string,
    apiKey: string,
  ): Promise<GeoCandidate[]> {
    return this.requestKakao(url, apiKey, (body) => {
      const parsed = v.safeParse(kakaoKeywordSearchResponseSchema, body);
      if (!parsed.success) {
        throw this.createInvalidResponseException(
          this.validationCause(parsed.issues),
        );
      }
      return parsed.output.documents.map((document) =>
        this.toGeoCandidate(document),
      );
    });
  }

  private async requestKakao<T>(
    url: string,
    apiKey: string,
    parse: (body: unknown) => T,
  ): Promise<T> {
    const started = Date.now();
    const signal = AbortSignal.timeout(KAKAO_REQUEST_TIMEOUT_MS);
    const requestUrl = new URL(url);
    let response: Response | undefined;

    try {
      response = await fetch(url, {
        headers: { Authorization: `KakaoAK ${apiKey}` },
        signal,
      });

      if (response.status === HttpStatus.TOO_MANY_REQUESTS) {
        throw new AppException(
          "KAKAO_RATE_LIMITED",
          "카카오 장소 검색 요청 한도를 초과했습니다.",
          HttpStatus.TOO_MANY_REQUESTS,
          { retryable: true },
        );
      }

      if (!response.ok) {
        throw new AppException(
          "KAKAO_REQUEST_FAILED",
          `카카오 장소 검색 요청에 실패했습니다. (status: ${response.status})`,
          HttpStatus.BAD_GATEWAY,
          { retryable: response.status >= 500 },
        );
      }

      return parse(await this.parseJson(response));
    } catch (cause) {
      const error =
        cause instanceof AppException
          ? cause
          : new AppException(
              "KAKAO_REQUEST_FAILED",
              "카카오 장소 검색 요청에 실패했습니다.",
              HttpStatus.BAD_GATEWAY,
              { cause },
            );
      throw new GeocoderRequestException(error, {
        endpoint: requestUrl.pathname,
        query: requestUrl.searchParams.get("query"),
        durationMs: Date.now() - started,
        timeoutMs: KAKAO_REQUEST_TIMEOUT_MS,
        timedOut: signal.aborted,
        httpStatus: response?.status,
      });
    }
  }

  private async resolveAddressCoordinate(
    areaName: string,
    apiKey: string,
  ): Promise<Coordinate | undefined> {
    if (!areaName.trim()) {
      return undefined;
    }

    try {
      const url = this.createAddressSearchUrl(areaName);
      return await this.requestKakao(url, apiKey, (body) => {
        const parsed = v.safeParse(kakaoAddressSearchResponseSchema, body);
        if (!parsed.success) {
          throw this.createInvalidResponseException(
            this.validationCause(parsed.issues),
          );
        }
        return this.toAddressCoordinate(parsed.output.documents[0]);
      });
    } catch (error) {
      // 주소 검색의 오류는 여기서 소비되므로 한 번만 기록한다.
      this.logger.warn(
        {
          err: error,
          provider: this.name,
          areaName,
          fallback: "keyword",
          ...(error instanceof GeocoderRequestException
            ? error.diagnostics
            : {}),
        },
        "Kakao address lookup failed; falling back to keyword search",
      );
      return undefined;
    }
  }

  private createAddressSearchUrl(areaName: string): string {
    const url = new URL(KAKAO_ADDRESS_SEARCH_URL);
    url.searchParams.set("query", areaName.trim());
    url.searchParams.set("size", "1");

    return url.toString();
  }

  private createKeywordSearchUrl(query: GeoQuery): string {
    const url = new URL(KAKAO_KEYWORD_SEARCH_URL);
    url.searchParams.set("query", this.createKeyword(query));
    url.searchParams.set("size", KAKAO_SEARCH_SIZE);

    return url.toString();
  }

  private createAddressBiasedKeywordSearchUrl(
    query: GeoQuery,
    addressCoordinate: Coordinate,
  ): string {
    const url = new URL(KAKAO_KEYWORD_SEARCH_URL);
    url.searchParams.set("query", query.placeName.trim());
    url.searchParams.set("x", String(addressCoordinate.lng));
    url.searchParams.set("y", String(addressCoordinate.lat));
    url.searchParams.set("radius", KAKAO_ADDRESS_BIAS_RADIUS);
    url.searchParams.set("sort", "distance");
    url.searchParams.set("size", KAKAO_SEARCH_SIZE);

    return url.toString();
  }

  private createKeyword(query: GeoQuery): string {
    return [query.areaName, query.placeName]
      .map((value) => value.trim())
      .filter(Boolean)
      .join(" ");
  }

  private async parseJson(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch (cause) {
      // JSON 파싱 오류 메시지에 응답 원문 일부가 들어갈 수 있다.
      throw this.createInvalidResponseException(
        cause instanceof SyntaxError
          ? new SyntaxError("Invalid Kakao JSON")
          : cause,
      );
    }
  }

  private validationCause(issues: readonly v.BaseIssue<unknown>[]): Error {
    // ValiError에는 실제 응답 값(input, path[].input, received)이 포함된다.
    const fieldPaths = issues.map(
      (issue) =>
        issue.path?.map((item) => String(item.key)).join(".") || "<root>",
    );
    return Object.assign(new Error("Kakao response schema validation failed"), {
      fieldPaths,
    });
  }

  private toAddressCoordinate(
    document: KakaoAddressDocument | undefined,
  ): Coordinate | undefined {
    if (!document) return undefined;

    return {
      lat: this.parseCoordinate(document.y),
      lng: this.parseCoordinate(document.x),
    };
  }

  private toGeoCandidate(document: KakaoKeywordDocument): GeoCandidate {
    return {
      provider: this.name,
      providerPlaceId: document.id,
      placeName: document.place_name,
      address: document.address_name,
      coordinate: {
        lat: this.parseCoordinate(document.y),
        lng: this.parseCoordinate(document.x),
      },
      distance: this.parseDistance(document.distance),
      mapUrl: document.place_url,
      phone: document.phone || undefined,
      category: document.category_name || undefined,
    };
  }

  private parseCoordinate(value: string): number {
    const coordinate = Number(value);

    if (!Number.isFinite(coordinate)) {
      throw this.createInvalidResponseException();
    }

    return coordinate;
  }

  private parseDistance(value: string | undefined): number | undefined {
    if (!value) return undefined;

    const distance = Number(value);

    if (!Number.isFinite(distance)) {
      throw this.createInvalidResponseException();
    }

    return distance;
  }

  private createInvalidResponseException(cause?: unknown): AppException {
    return new AppException(
      "KAKAO_RESPONSE_INVALID",
      "카카오 장소 검색 응답 형식이 올바르지 않습니다.",
      HttpStatus.BAD_GATEWAY,
      // 같은 요청은 재시도해도 같은 파싱 오류를 반복할 뿐이라 영구 실패로 취급한다.
      { retryable: false, cause },
    );
  }
}
