import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
} from "@nestjs/common";
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { ApiRoomForbidden } from "../../common/decorators/api-room-forbidden.decorator";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { RequireCurrentUser } from "../../common/decorators/require-current-user.decorator";
import type { RequestUser } from "../../common/guards/current-user.guard";
import { ValibotPipe } from "../../common/pipes/valibot.pipe";
import { QuerySchema } from "../../common/swagger/query-schema.decorator";
import {
  type CreateRoomRequest,
  createRoomRequestApiSchema,
  createRoomRequestSchema,
  errorResponseApiSchema,
  type ListRoomsQuery,
  listRoomsQuerySchema,
  okResponseApiSchema,
  roomDetailResponseApiSchema,
  roomListResponseApiSchema,
  roomMemberListResponseApiSchema,
  roomResponseApiSchema,
  type TransferOwnerRequest,
  transferOwnerRequestApiSchema,
  transferOwnerRequestSchema,
  type UpdateRoomRequest,
  updateRoomRequestApiSchema,
  updateRoomRequestSchema,
  uuidParamSchema,
} from "./room.dto";
import { RoomService } from "./room.service";
import type {
  RoomDetailResponse,
  RoomMemberResponse,
  RoomResponse,
  RoomSummaryResponse,
} from "./room.type";

const OK = { ok: true } as const;

@ApiTags("room")
@RequireCurrentUser()
@Controller("api/v1/rooms")
export class RoomController {
  constructor(private readonly roomService: RoomService) {}

  @Post()
  @ApiOperation({
    summary: "공동방 생성",
    description: "생성자가 방장(owner)이 된다.",
  })
  @ApiBody({ schema: createRoomRequestApiSchema })
  @ApiResponse({ status: 201, schema: roomResponseApiSchema })
  @ApiRoomForbidden()
  createRoom(
    @CurrentUser() user: RequestUser,
    @Body(new ValibotPipe(createRoomRequestSchema)) body: CreateRoomRequest,
  ): Promise<RoomResponse> {
    return this.roomService.createRoom(user, body);
  }

  @Get()
  @ApiOperation({
    summary: "내가 속한 방 목록",
    description:
      "나간 방은 제외. 꾹 게스트에게는 개인방만 반환한다. ?showHasPlaceId=로 장소 저장 여부 및 매칭 핀 ID, ?showUsers=true로 멤버 목록 포함.",
  })
  @ApiResponse({ status: 200, schema: roomListResponseApiSchema })
  @ApiResponse({
    status: 400,
    description:
      "전달한 showHasPlaceId 값이 UUID 형식이 아니거나 showUsers 값이 true 또는 false가 아닌 경우 (VALIDATION_ERROR)",
    schema: errorResponseApiSchema,
  })
  listRooms(
    @CurrentUser() user: RequestUser,
    @QuerySchema(listRoomsQuerySchema) query: ListRoomsQuery,
  ): Promise<RoomSummaryResponse[]> {
    return this.roomService.listRooms(user, query);
  }

  @Get(":roomId")
  @ApiOperation({
    summary: "방 상세 조회",
    description:
      "방 정보 + 핀 수·멤버 수 메타. 핀 목록은 GET /api/v1/pins?roomId=로 별도 조회.",
  })
  @ApiResponse({ status: 200, schema: roomDetailResponseApiSchema })
  @ApiRoomForbidden("NOT_ROOM_MEMBER")
  @ApiResponse({ status: 404, schema: errorResponseApiSchema })
  getRoomDetail(
    @CurrentUser() user: RequestUser,
    @Param("roomId", new ValibotPipe(uuidParamSchema)) roomId: string,
  ): Promise<RoomDetailResponse> {
    return this.roomService.getRoomDetail(user, roomId);
  }

  @Patch(":roomId")
  @ApiOperation({
    summary: "방 편집 (방장만)",
    description: "개인방은 편집 대상이 아니다(403 PERSONAL_ROOM_NOT_ALLOWED).",
  })
  @ApiBody({ schema: updateRoomRequestApiSchema })
  @ApiResponse({ status: 200, schema: roomResponseApiSchema })
  @ApiRoomForbidden("NOT_ROOM_OWNER", "PERSONAL_ROOM_NOT_ALLOWED")
  updateRoom(
    @CurrentUser() user: RequestUser,
    @Param("roomId", new ValibotPipe(uuidParamSchema)) roomId: string,
    @Body(new ValibotPipe(updateRoomRequestSchema)) body: UpdateRoomRequest,
  ): Promise<RoomResponse> {
    return this.roomService.updateRoom(user, roomId, body);
  }

  @Put(":roomId/owner")
  @ApiOperation({
    summary: "방장 위임 (방장만)",
    description: "방장이 방을 나가려면 먼저 이 API로 위임을 완료해야 한다.",
  })
  @ApiBody({ schema: transferOwnerRequestApiSchema })
  @ApiResponse({ status: 200, schema: okResponseApiSchema })
  @ApiResponse({ status: 400, schema: errorResponseApiSchema })
  @ApiRoomForbidden("NOT_ROOM_OWNER", "PERSONAL_ROOM_NOT_ALLOWED")
  async transferOwner(
    @CurrentUser() user: RequestUser,
    @Param("roomId", new ValibotPipe(uuidParamSchema)) roomId: string,
    @Body(new ValibotPipe(transferOwnerRequestSchema))
    body: TransferOwnerRequest,
  ): Promise<typeof OK> {
    await this.roomService.transferOwner(user, roomId, body);
    return OK;
  }

  @Delete(":roomId/members/me")
  @ApiRoomForbidden("NOT_ROOM_MEMBER", "PERSONAL_ROOM_NOT_ALLOWED")
  @ApiOperation({
    summary: "방 나가기",
    description:
      "일반 멤버는 나가기. 방장+다른 멤버 존재 시 409(위임 선행). 방장+마지막 멤버면 방 삭제.",
  })
  @ApiResponse({ status: 200, schema: okResponseApiSchema })
  @ApiResponse({
    status: 409,
    description: "방장이 위임 없이 나가기를 요청 (OWNER_TRANSFER_REQUIRED)",
    schema: errorResponseApiSchema,
  })
  async leaveRoom(
    @CurrentUser() user: RequestUser,
    @Param("roomId", new ValibotPipe(uuidParamSchema)) roomId: string,
  ): Promise<typeof OK> {
    await this.roomService.leaveRoom(user, roomId);
    return OK;
  }

  @Get(":roomId/members")
  @ApiRoomForbidden("NOT_ROOM_MEMBER")
  @ApiOperation({
    summary: "방 멤버 목록 (방장 위임 대상 선택 모달용)",
    description:
      "정렬: 최근에 장소를 저장한 멤버가 먼저, 핀 없는 멤버는 가입순으로 뒤. 방 목록 ?showUsers=true의 users에도 동일 적용.",
  })
  @ApiResponse({ status: 200, schema: roomMemberListResponseApiSchema })
  listMembers(
    @CurrentUser() user: RequestUser,
    @Param("roomId", new ValibotPipe(uuidParamSchema)) roomId: string,
  ): Promise<RoomMemberResponse[]> {
    return this.roomService.listMembers(user, roomId);
  }
}
