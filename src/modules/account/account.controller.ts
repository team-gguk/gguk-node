import { Body, Controller, Delete, Param, Post } from "@nestjs/common";
import {
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
import { AuthUid } from "../../common/decorators/auth-uid.decorator";
import { RequireAuthUid } from "../../common/decorators/require-auth-uid.decorator";
import { RequireCurrentUser } from "../../common/decorators/require-current-user.decorator";
import { SessionId } from "../../common/decorators/session-id.decorator";
import { ValibotPipe } from "../../common/pipes/valibot.pipe";
import {
  errorApiSchema,
  IDENTITY_PROVIDERS,
  type IdentityProvider,
  identityResponseApiSchema,
  okResponseApiSchema,
  providerParamSchema,
  type SocialCredential,
  socialCredentialApiExamples,
  socialCredentialApiSchema,
  socialCredentialSchema,
} from "./account.dto";

import { IdentityService } from "./identity.service";
import { WithdrawalService } from "./withdrawal.service";

@ApiTags("user")
@Controller("api/v1/users/me")
export class AccountController {
  constructor(
    private readonly identities: IdentityService,
    private readonly withdrawal: WithdrawalService,
  ) {}

  @Post("identities")
  // RequireCurrentUser의 401 문서를 덮어써야 하므로 그 위에 둔다.
  @ApiResponse({
    status: 401,
    description:
      "인증 실패 (UNAUTHORIZED / TOKEN_EXPIRED), 미등록 유저 (USER_NOT_REGISTERED) " +
      "또는 소셜 토큰 검증 실패 (INVALID_SOCIAL_TOKEN)",
    schema: errorApiSchema(
      "UNAUTHORIZED",
      "TOKEN_EXPIRED",
      "USER_NOT_REGISTERED",
      "INVALID_SOCIAL_TOKEN",
    ),
  })
  @RequireCurrentUser()
  @ApiOperation({
    summary: "로그인 수단 추가",
    description:
      "꾹 access 토큰으로 로그인 수단이 이미 있는 회원 계정에 소셜 계정을 추가한다. " +
      "게스트의 첫 연결은 POST /auth/login에서 진행한다. 추가 연결 시 현재 세션은 유지된다. " +
      "제공자마다 하나씩, 최대 세 개까지 연결할 수 있다.",
  })
  @ApiBody({
    schema: socialCredentialApiSchema,
    examples: socialCredentialApiExamples,
  })
  @ApiResponse({
    status: 201,
    description: "추가된 로그인 수단",
    schema: identityResponseApiSchema,
  })
  @ApiResponse({
    status: 400,
    description: "요청 형식 오류 (VALIDATION_ERROR)",
    schema: errorApiSchema("VALIDATION_ERROR"),
  })
  @ApiResponse({
    status: 403,
    description:
      "Firebase 토큰은 POST /auth/guest에서 꾹 토큰으로 교환한다 (GGUK_SESSION_REQUIRED). " +
      "게스트는 POST /auth/login에서 첫 소셜 로그인을 진행한다 (SOCIAL_LOGIN_REQUIRED).",
    schema: errorApiSchema("GGUK_SESSION_REQUIRED", "SOCIAL_LOGIN_REQUIRED"),
  })
  @ApiResponse({
    status: 409,
    description:
      "다른 계정에 연결된 소셜 계정 (IDENTITY_ALREADY_LINKED) 또는 " +
      "같은 제공자를 이미 연결함 (PROVIDER_ALREADY_LINKED)",
    schema: errorApiSchema(
      "IDENTITY_ALREADY_LINKED",
      "PROVIDER_ALREADY_LINKED",
    ),
  })
  @ApiResponse({
    status: 502,
    description: "소셜 제공자 일시 장애 (PROVIDER_UNAVAILABLE)",
    schema: errorApiSchema("PROVIDER_UNAVAILABLE"),
  })
  linkIdentity(
    @AuthUid() authUid: string,
    @SessionId() sid: string | null,
    @Body(new ValibotPipe(socialCredentialSchema)) body: SocialCredential,
  ) {
    return this.identities.link(authUid, sid, body);
  }

  @Delete("identities/:provider")
  @RequireCurrentUser()
  @ApiOperation({
    summary: "로그인 수단 해제",
    description:
      "꾹 access 토큰으로 지정한 제공자의 연결을 해제한다. 마지막 로그인 수단은 해제할 수 없다. " +
      "Apple 연결을 해제하면 서버가 보관한 Apple 토큰도 폐기한다.",
  })
  @ApiParam({ name: "provider", enum: IDENTITY_PROVIDERS })
  @ApiResponse({ status: 200, schema: okResponseApiSchema })
  @ApiResponse({
    status: 400,
    description: "지원하지 않는 provider (VALIDATION_ERROR)",
    schema: errorApiSchema("VALIDATION_ERROR"),
  })
  @ApiResponse({
    status: 403,
    description:
      "Firebase 토큰은 POST /auth/guest에서 꾹 토큰으로 교환한다 (GGUK_SESSION_REQUIRED).",
    schema: errorApiSchema("GGUK_SESSION_REQUIRED"),
  })
  @ApiResponse({
    status: 404,
    description: "연결한 적 없는 제공자 (IDENTITY_NOT_FOUND)",
    schema: errorApiSchema("IDENTITY_NOT_FOUND"),
  })
  @ApiResponse({
    status: 409,
    description: "남은 로그인 수단이 하나뿐 (LAST_IDENTITY)",
    schema: errorApiSchema("LAST_IDENTITY"),
  })
  @ApiResponse({
    status: 502,
    description:
      "Apple 토큰 폐기 실패 (PROVIDER_UNAVAILABLE). 연결은 그대로 남아 있으므로 다시 시도한다.",
    schema: errorApiSchema("PROVIDER_UNAVAILABLE"),
  })
  unlinkIdentity(
    @AuthUid() authUid: string,
    @SessionId() sid: string | null,
    @Param("provider", new ValibotPipe(providerParamSchema))
    provider: IdentityProvider,
  ) {
    return this.identities.unlink(authUid, sid, provider);
  }

  @Delete()
  // 프로필을 만들기 전 계정도 탈퇴할 수 있다.
  @RequireAuthUid()
  @ApiOperation({
    summary: "회원 탈퇴",
    description:
      "활성 꾹 세션이 있으면 프로필 등록 전에도 탈퇴할 수 있다. " +
      "모든 기기의 세션과 푸시 등록, 소셜 연결을 해제한다. " +
      "개인방과 혼자 남은 공동방은 삭제한다. 방장으로 있는 공동방은 가장 먼저 들어온 멤버에게 넘긴다. " +
      "공동방에 남긴 핀과 코멘트는 유지하고, 본인이 발급한 초대 링크는 만료한다. " +
      "같은 소셜 계정으로 다시 로그인하면 새 계정이 된다.",
  })
  @ApiResponse({ status: 200, schema: okResponseApiSchema })
  @ApiResponse({
    status: 403,
    description:
      "Firebase 토큰은 POST /auth/guest에서 꾹 토큰으로 교환한다 (GGUK_SESSION_REQUIRED).",
    schema: errorApiSchema("GGUK_SESSION_REQUIRED"),
  })
  @ApiResponse({
    status: 502,
    description:
      "Apple 토큰 폐기 실패 (PROVIDER_UNAVAILABLE). Apple을 연결한 계정에서만 발생한다. " +
      "탈퇴는 처리되지 않았으므로 다시 시도한다.",
    schema: errorApiSchema("PROVIDER_UNAVAILABLE"),
  })
  withdraw(@AuthUid() authUid: string, @SessionId() sid: string | null) {
    return this.withdrawal.withdraw(authUid, sid);
  }
}
