import { HttpStatus } from "@nestjs/common";
import { AppException } from "../../common/exceptions/app.exception";

/** 로그인 수단 변경과 탈퇴는 구버전 Firebase 토큰을 꾹 토큰으로 교환한 뒤에만 허용한다. */
export function requireSessionId(sid: string | null): string {
  if (sid === null) {
    throw new AppException(
      "GGUK_SESSION_REQUIRED",
      "계정을 변경하려면 꾹 세션이 필요합니다.",
      HttpStatus.FORBIDDEN,
    );
  }
  return sid;
}
