import { Module } from "@nestjs/common";
import { GEOCODER_PROVIDERS, GeocoderService } from "./geocoder.service";
import { KakaoProvider } from "./providers/kakao.provider";

@Module({
  providers: [
    KakaoProvider,
    {
      provide: GEOCODER_PROVIDERS,
      // GoogleProvider는 실제 검색 구현 전까지 등록하지 않는다.
      useFactory: (kakao: KakaoProvider) => [kakao],
      inject: [KakaoProvider],
    },
    GeocoderService,
  ],
  exports: [GeocoderService],
})
export class GeocoderModule {}
