import { randomUUID } from "node:crypto";
import {
  Body,
  Controller,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from "@nestjs/swagger";
import { RequireAuthUid } from "../../common/decorators/require-auth-uid.decorator";
import { SessionId } from "../../common/decorators/session-id.decorator";
import {
  AUTHORIZATION_HEADER,
  authenticate,
  type RequestWithAuthUid,
} from "../../common/guards/auth-uid.guard";
import { readRequestHeader } from "../../common/guards/request-header";
import { ValibotPipe } from "../../common/pipes/valibot.pipe";
import { errorApiSchema } from "../../common/swagger/error-response";
import { FirebaseTokenVerifier } from "../../infrastructures/auth/firebase-token-verifier";
import { invalidToken } from "../../infrastructures/auth/token-verifier";
import {
  noStoreApiHeaders,
  okResponseApiSchema,
  type RefreshRequest,
  refreshRequestApiSchema,
  refreshRequestSchema,
  type SocialCredential,
  socialCredentialApiExamples,
  socialCredentialApiSchema,
  socialCredentialSchema,
  tokenPairResponseApiSchema,
} from "./account.dto";
import type { TokenPair } from "./account.type";
import { LoginService } from "./login.service";
import { SessionService } from "./session.service";

@ApiTags("auth")
@Controller("api/v1/auth")
export class AuthController {
  constructor(
    private readonly loginService: LoginService,
    private readonly sessionService: SessionService,
    private readonly firebaseTokenVerifier: FirebaseTokenVerifier,
  ) {}

  @Post("guest")
  @HttpCode(HttpStatus.OK)
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    summary: "게스트 시작",
    description:
      "로그인 수단 없이 쓸 수 있는 꾹 토큰 쌍을 발급한다. 요청 본문은 없다. " +
      "Bearer 없이 호출하면 새 계정이 된다. 이후 흐름은 로그인과 같아서, 앱은 GET /users/me를 호출하고 " +
      "401 USER_NOT_REGISTERED를 받으면 프로필 설정(POST /users)으로 보낸다.\n\n" +
      "구버전에서 업데이트한 앱은 첫 실행 때 기기에 남아 있는 Firebase ID 토큰을 Bearer로 함께 보낸다. " +
      "개인방은 바로 이용할 수 있고 기존 공동방은 방 목록에 계속 표시된다. " +
      "소셜 계정이 연결되지 않은 게스트는 공동방 상세·카드·핀 조회나 공동방 생성·참여 시 " +
      "403 SOCIAL_LOGIN_REQUIRED를 받는다. POST /auth/login으로 로그인하면 공동방을 이용할 수 있다. " +
      "교환에 성공하면 앱은 Firebase에서 signOut하고, 이후에는 꾹 토큰만 쓴다.\n\n" +
      "게스트 세션의 refresh 토큰은 10년 동안 유효하다. 만료되거나 로그아웃하면 게스트 계정은 되찾을 수 없다.",
  })
  // 인증은 선택이다. Bearer 없이도 호출할 수 있다.
  @ApiBearerAuth()
  @ApiSecurity({})
  @ApiResponse({
    status: 200,
    description: "토큰 쌍. 새 게스트와 이어 쓰는 게스트 모두 같은 형태다.",
    schema: tokenPairResponseApiSchema,
    headers: noStoreApiHeaders,
  })
  @ApiResponse({
    status: 401,
    description:
      "첨부한 Firebase 토큰이 유효하지 않음 (UNAUTHORIZED / TOKEN_EXPIRED)",
    schema: errorApiSchema("UNAUTHORIZED", "TOKEN_EXPIRED"),
  })
  async guest(@Req() request: RequestWithAuthUid): Promise<TokenPair> {
    // 토큰이 잘못됐을 때 새 계정을 만들면 기록을 잃으므로, 헤더가 아예 없을 때만 만든다.
    const authUid =
      readRequestHeader(request, AUTHORIZATION_HEADER) === undefined
        ? randomUUID()
        : (await authenticate(request, this.firebaseTokenVerifier)).uid;
    return await this.sessionService.issue(authUid);
  }

  @Post("login")
  @Header("Cache-Control", "no-store")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "소셜 로그인",
    description:
      "소셜 ID 토큰을 검증하고 꾹 토큰 쌍을 발급한다. 처음 보는 소셜 계정이면 계정을 새로 만든다. " +
      "응답에는 프로필 등록 여부가 없으므로, 앱은 이어서 GET /users/me를 호출하고 " +
      "401 USER_NOT_REGISTERED를 받으면 프로필 설정(POST /users)으로 보낸다.\n\n" +
      "게스트로 쓰다가 로그인할 때는 게스트의 access 토큰을 Bearer로 함께 보낸다. " +
      "처음 연결하는 소셜 계정이면 게스트 계정을 그대로 회원으로 전환한다. " +
      "이미 다른 꾹 계정에 연결돼 있으면 게스트의 개인방 기록과 공동방을 그 계정으로 옮기고 게스트 세션을 모두 종료한다. " +
      "기존 계정에 프로필이 있으면 그 프로필을 유지하고, 없으면 게스트 프로필을 이어 쓴다. " +
      "이관이나 세션 발급이 실패하면 게스트 기록과 세션은 유지된다. " +
      "어느 경우든 앱은 응답으로 받은 토큰 쌍으로 교체한다.",
  })
  // 인증은 선택이다. Bearer 없이도 호출할 수 있다.
  @ApiBearerAuth()
  @ApiSecurity({})
  @ApiBody({
    schema: socialCredentialApiSchema,
    examples: socialCredentialApiExamples,
  })
  @ApiResponse({
    status: 200,
    description: "토큰 쌍. 신규 가입과 기존 계정 로그인 모두 같은 형태다.",
    schema: tokenPairResponseApiSchema,
    headers: noStoreApiHeaders,
  })
  @ApiResponse({
    status: 400,
    description: "요청 형식 오류 (VALIDATION_ERROR)",
    schema: errorApiSchema("VALIDATION_ERROR"),
  })
  @ApiResponse({
    status: 401,
    description:
      "소셜 토큰 검증 실패 (INVALID_SOCIAL_TOKEN) 또는 첨부한 게스트 토큰이 " +
      "유효하지 않음 (UNAUTHORIZED / TOKEN_EXPIRED)",
    schema: errorApiSchema(
      "INVALID_SOCIAL_TOKEN",
      "UNAUTHORIZED",
      "TOKEN_EXPIRED",
    ),
  })
  @ApiResponse({
    status: 502,
    description: "소셜 제공자 일시 장애 (PROVIDER_UNAVAILABLE)",
    schema: errorApiSchema("PROVIDER_UNAVAILABLE"),
  })
  @ApiResponse({
    status: 500,
    description: "로그인 처리 중 서버 오류 (INTERNAL_SERVER_ERROR)",
    schema: errorApiSchema("INTERNAL_SERVER_ERROR"),
  })
  login(
    @Body(new ValibotPipe(socialCredentialSchema)) body: SocialCredential,
    @Req() request: unknown,
  ): Promise<TokenPair> {
    return this.loginService.login(
      body,
      readRequestHeader(request, "authorization"),
    );
  }

  @Post("refresh")
  @HttpCode(HttpStatus.OK)
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    summary: "토큰 갱신",
    description:
      "access 토큰과 refresh 토큰을 함께 교체한다. 교체한 뒤 60초 동안은 새 토큰이나 직전 토큰으로 요청해도 " +
      "같은 토큰 쌍을 돌려준다. 응답을 받지 못했거나 본앱과 공유 익스텐션이 동시에 갱신하는 경우를 위한 것이다. " +
      "그보다 오래된 토큰을 다시 쓰면 세션을 폐기한다.",
  })
  @ApiBody({ schema: refreshRequestApiSchema })
  @ApiResponse({
    status: 200,
    description: "새 토큰 쌍",
    schema: tokenPairResponseApiSchema,
    headers: noStoreApiHeaders,
  })
  @ApiResponse({
    status: 400,
    description: "요청 형식 오류 (VALIDATION_ERROR)",
    schema: errorApiSchema("VALIDATION_ERROR"),
  })
  @ApiResponse({
    status: 401,
    description:
      "refresh 토큰이 만료됐거나 폐기됐거나 유효하지 않음 (INVALID_REFRESH_TOKEN). 다시 로그인해야 한다.",
    schema: errorApiSchema("INVALID_REFRESH_TOKEN"),
  })
  refresh(
    @Body(new ValibotPipe(refreshRequestSchema)) body: RefreshRequest,
  ): Promise<TokenPair> {
    return this.sessionService.refresh(body.refreshToken);
  }

  @Post("logout")
  @HttpCode(HttpStatus.OK)
  @RequireAuthUid()
  @ApiOperation({
    summary: "현재 기기 로그아웃",
    description:
      "access 토큰의 세션을 폐기하고 이 세션이 등록한 푸시 토큰을 해제한다. 요청 본문은 없다. " +
      "다른 기기의 세션은 유지된다. 게스트가 로그아웃하면 그 계정은 되찾을 수 없다.",
  })
  @ApiResponse({ status: 200, schema: okResponseApiSchema })
  async logout(@SessionId() sessionId: string | null): Promise<{ ok: true }> {
    // Firebase 토큰에는 끊을 세션이 없다.
    if (!sessionId) throw invalidToken();
    await this.sessionService.revoke(sessionId);
    return { ok: true };
  }
}
