import { HttpStatus } from "@nestjs/common";
import { AppException } from "../../common/exceptions/app.exception";
import type { GeocoderService } from "../../infrastructures/geocoder/geocoder.service";
import type { PlaceQuery } from "./place.type";

export async function geocodePlaceQueries(
  queries: readonly PlaceQuery[],
  geocoder: Pick<GeocoderService, "searchAll">,
) {
  const settled = await Promise.allSettled(
    queries.map((query) =>
      geocoder.searchAll({
        placeName: query.place_name,
        areaName: query.area_name,
        areaType: query.area_type,
      }),
    ),
  );

  if (
    settled.length > 0 &&
    settled.every((result) => result.status === "rejected")
  ) {
    throw new AppException(
      "GEOCODER_ALL_FAILED",
      "장소 검색이 모두 실패했습니다.",
      HttpStatus.BAD_GATEWAY,
      {
        cause: new AggregateError(
          settled.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
          ),
          "All place queries failed",
        ),
      },
    );
  }

  return settled;
}
