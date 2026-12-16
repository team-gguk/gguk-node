import { ApiResponse } from "@nestjs/swagger";
import { errorApiSchema } from "../../modules/account/account.dto";

/** 공동방 이용 시 기존 방별 권한 오류와 로그인 안내를 함께 문서화한다. */
export function ApiRoomForbidden(...codes: string[]) {
  return ApiResponse({
    status: 403,
    description:
      "게스트가 공동방을 이용하려면 소셜 로그인이 필요하다 (SOCIAL_LOGIN_REQUIRED).",
    schema: errorApiSchema("SOCIAL_LOGIN_REQUIRED", ...codes),
  });
}
