import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from "@nestjs/common";
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { RequireCurrentUser } from "../../common/decorators/require-current-user.decorator";
import type { RequestUser } from "../../common/guards/current-user.guard";
import { ValibotPipe } from "../../common/pipes/valibot.pipe";
import { ApiError, errorApiSchema } from "../../common/swagger/error-response";
import {
  invitationCodeParamSchema,
  invitationCodeResponseApiSchema,
  invitationPreviewResponseApiSchema,
  type JoinRoomRequest,
  joinRoomRequestApiSchema,
  joinRoomRequestSchema,
  okResponseApiSchema,
  roomIdParamSchema,
} from "./invitation.dto";
import { InvitationService } from "./invitation.service";
import type {
  InvitationCodeResponse,
  InvitationPreviewResponse,
} from "./invitation.type";

@ApiTags("invitation")
@Controller("api/v1")
export class InvitationController {
  constructor(private readonly invitationService: InvitationService) {}

  @Post("rooms/:roomId/invitations")
  // 이미 있으면 기존 코드를 돌려주는 멱등 발급이라 201이 아닌 200을 준다.
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "내 초대 링크 발급",
    description:
      "멤버당 초대 1개다. 이미 발급했다면 같은 code를 돌려준다(재발급·만료 없음). " +
      "클라이언트가 gguk.org/r/{code} 형태로 링크를 조립한다. 개인방은 초대할 수 없다.",
  })
  @RequireCurrentUser()
  @ApiError(400, "VALIDATION_ERROR")
  @ApiResponse({
    status: 200,
    description: "초대 코드 (기존 초대가 있으면 같은 값)",
    schema: invitationCodeResponseApiSchema,
  })
  @ApiResponse({
    status: 403,
    description:
      "방 멤버가 아니거나 개인방 (NOT_ROOM_MEMBER / PERSONAL_ROOM_NOT_ALLOWED)",
    schema: errorApiSchema("NOT_ROOM_MEMBER", "PERSONAL_ROOM_NOT_ALLOWED"),
  })
  @ApiResponse({
    status: 404,
    description: "방 없음 (ROOM_NOT_FOUND)",
    schema: errorApiSchema("ROOM_NOT_FOUND"),
  })
  createInvitation(
    @CurrentUser() user: RequestUser,
    @Param("roomId", new ValibotPipe(roomIdParamSchema)) roomId: string,
  ): Promise<InvitationCodeResponse> {
    return this.invitationService.create(user.id, roomId);
  }

  @Get("invitations/:code")
  @ApiOperation({
    summary: "초대 코드로 방 미리보기",
    description:
      "인증이 필요 없다(앱 설치 전·온보딩 전 진입). 초대자와 방 정보를 최소로 노출한다.",
  })
  @ApiResponse({
    status: 200,
    description: "방 미리보기",
    schema: invitationPreviewResponseApiSchema,
  })
  @ApiError(400, "VALIDATION_ERROR")
  @ApiResponse({
    status: 403,
    description: "개인방 (PERSONAL_ROOM_NOT_ALLOWED)",
    schema: errorApiSchema("PERSONAL_ROOM_NOT_ALLOWED"),
  })
  @ApiResponse({
    status: 404,
    description: "초대 없음 (INVITATION_NOT_FOUND)",
    schema: errorApiSchema("INVITATION_NOT_FOUND"),
  })
  previewInvitation(
    @Param("code", new ValibotPipe(invitationCodeParamSchema)) code: string,
  ): Promise<InvitationPreviewResponse> {
    return this.invitationService.preview(code);
  }

  @Post("rooms/:roomId/members")
  // 멱등이라 매번 생성되지 않으므로 201이 아닌 200을 준다.
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "방 합류",
    description:
      "body의 inviteCode가 path의 roomId에 속한 활성 코드인지 검증한다. " +
      "이미 멤버면 오류 대신 멱등 응답을 준다. 나갔던 방에는 다시 합류할 수 있다.",
  })
  @RequireCurrentUser()
  @ApiBody({ schema: joinRoomRequestApiSchema })
  @ApiResponse({
    status: 200,
    description: "합류 완료(또는 이미 멤버 — 멱등)",
    schema: okResponseApiSchema,
  })
  @ApiResponse({
    status: 400,
    description:
      "잘못된 입력 (VALIDATION_ERROR) 또는 코드와 방 불일치 (INVALID_INVITE_CODE)",
    schema: errorApiSchema("VALIDATION_ERROR", "INVALID_INVITE_CODE"),
  })
  @ApiResponse({
    status: 403,
    description: "개인방 (PERSONAL_ROOM_NOT_ALLOWED)",
    schema: errorApiSchema("PERSONAL_ROOM_NOT_ALLOWED"),
  })
  @ApiResponse({
    status: 404,
    description: "초대 없음 (INVITATION_NOT_FOUND)",
    schema: errorApiSchema("INVITATION_NOT_FOUND"),
  })
  async joinRoom(
    @CurrentUser() user: RequestUser,
    @Param("roomId", new ValibotPipe(roomIdParamSchema)) roomId: string,
    @Body(new ValibotPipe(joinRoomRequestSchema)) body: JoinRoomRequest,
  ): Promise<{ ok: true }> {
    await this.invitationService.join(
      user.id,
      user.nickname,
      roomId,
      body.inviteCode,
    );
    return { ok: true };
  }
}
