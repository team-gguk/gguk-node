import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
} from "@nestjs/common";
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { ApiRoomForbidden } from "../../common/decorators/api-room-forbidden.decorator";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { RequireCurrentUser } from "../../common/decorators/require-current-user.decorator";
import type { RequestUser } from "../../common/guards/current-user.guard";
import { ValibotPipe } from "../../common/pipes/valibot.pipe";
import { ApiError } from "../../common/swagger/error-response";
import { QuerySchema } from "../../common/swagger/query-schema.decorator";
import {
  type DuplicatePinRequest,
  duplicatePinRequestApiSchema,
  duplicatePinRequestSchema,
  errorResponseApiSchema,
  type ListPinsQuery,
  listPinsQuerySchema,
  okResponseApiSchema,
  pinDetailResponseApiSchema,
  pinListResponseApiSchema,
  uuidParamSchema,
} from "./pin.dto";
import { PinService } from "./pin.service";
import type { PinDetailResponse, PinListResponse } from "./pin.type";

const OK = { ok: true } as const;

@ApiTags("pin")
@RequireCurrentUser()
@Controller("api/v1/pins")
export class PinController {
  constructor(private readonly pinService: PinService) {}

  @Get()
  @ApiOperation({
    summary: "핀 목록 조회",
    description:
      "roomId 지정 시 해당 방, 미지정 시 이용 가능한 활성 방의 핀 목록(좌표 포함). 꾹 게스트는 개인방만 조회할 수 있다. 5종 정렬(all, ggukPick, latest, distance, commented) 및 3종 카테고리 필터(all, cafe, restaurant) 지원. page/pageSize 미지정 시 전체 반환(지도 전체 보기), 지정 시 offset 페이지네이션.",
  })
  @ApiResponse({ status: 200, schema: pinListResponseApiSchema })
  @ApiResponse({ status: 400, schema: errorResponseApiSchema })
  @ApiRoomForbidden("NOT_ROOM_MEMBER")
  listPins(
    @CurrentUser() user: RequestUser,
    @QuerySchema(listPinsQuerySchema) query: ListPinsQuery,
  ): Promise<PinListResponse> {
    return this.pinService.listPins(user, query);
  }

  @Get(":pinId")
  @ApiOperation({
    summary: "장소(핀) 상세 조회",
    description: "장소 정보(places 컬럼 전체) + 출처 링크 + 저장한 멤버 프로필",
  })
  @ApiError(400, "VALIDATION_ERROR")
  @ApiResponse({ status: 200, schema: pinDetailResponseApiSchema })
  @ApiRoomForbidden("NOT_ROOM_MEMBER")
  @ApiResponse({ status: 404, schema: errorResponseApiSchema })
  getPinDetail(
    @CurrentUser() user: RequestUser,
    @Param("pinId", new ValibotPipe(uuidParamSchema)) pinId: string,
  ): Promise<PinDetailResponse> {
    return this.pinService.getPinDetail(user, pinId);
  }

  @Post(":pinId/duplicate")
  @HttpCode(200)
  @ApiOperation({
    summary: '다른 방에 핀 복제 ("다른 방에 공유")',
    description:
      "원본 방·모든 대상 방 멤버십 검증. 대상 방 중 하나라도 같은 장소가 있으면 409로 전체 거절.",
  })
  @ApiBody({ schema: duplicatePinRequestApiSchema })
  @ApiError(400, "VALIDATION_ERROR")
  @ApiError(404, "PIN_NOT_FOUND", "ROOM_NOT_FOUND")
  @ApiResponse({ status: 200, schema: okResponseApiSchema })
  @ApiRoomForbidden("NOT_ROOM_MEMBER")
  @ApiResponse({
    status: 409,
    description: "DUPLICATE_PIN_IN_ROOM",
    schema: errorResponseApiSchema,
  })
  async duplicatePin(
    @CurrentUser() user: RequestUser,
    @Param("pinId", new ValibotPipe(uuidParamSchema)) pinId: string,
    @Body(new ValibotPipe(duplicatePinRequestSchema))
    body: DuplicatePinRequest,
  ): Promise<typeof OK> {
    await this.pinService.duplicatePin(user, pinId, body);
    return OK;
  }

  @Post(":pinId/accesses")
  @HttpCode(200)
  @ApiOperation({
    summary: "핀 접근 기록 (사용자별)",
    description:
      "홈 카드 덱의 묵힘 계산과 클릭수 집계의 원천. append-only 로그.",
  })
  @ApiError(400, "VALIDATION_ERROR")
  @ApiError(404, "PIN_NOT_FOUND")
  @ApiResponse({ status: 200, schema: okResponseApiSchema })
  @ApiRoomForbidden("NOT_ROOM_MEMBER")
  async recordAccess(
    @CurrentUser() user: RequestUser,
    @Param("pinId", new ValibotPipe(uuidParamSchema)) pinId: string,
  ): Promise<typeof OK> {
    await this.pinService.recordAccess(user, pinId);
    return OK;
  }

  @Delete(":pinId")
  @HttpCode(200)
  @ApiOperation({
    summary: "장소(핀) 삭제",
    description:
      "해당 방에서 핀과 관련 코멘트를 soft delete한다. 등록한 사람만 삭제할 수 있고, 등록자가 방을 나갔거나 탈퇴했으면 방의 다른 멤버도 삭제할 수 있다. 방장이라도 등록자가 방에 남아 있으면 삭제할 수 없다.",
  })
  @ApiResponse({ status: 200, schema: okResponseApiSchema })
  @ApiResponse({ status: 400, schema: errorResponseApiSchema })
  @ApiRoomForbidden("NOT_ROOM_MEMBER", "PIN_DELETE_FORBIDDEN")
  @ApiResponse({ status: 404, schema: errorResponseApiSchema })
  async deletePin(
    @CurrentUser() user: RequestUser,
    @Param("pinId", new ValibotPipe(uuidParamSchema)) pinId: string,
  ): Promise<typeof OK> {
    await this.pinService.deletePin(user, pinId);
    return OK;
  }
}
