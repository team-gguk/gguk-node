import {
  type CanActivate,
  type ExecutionContext,
  HttpStatus,
  Injectable,
  Logger,
} from "@nestjs/common";
import type { VerifiedToken } from "../../infrastructures/auth/auth.type";
import { TokenVerifier } from "../../infrastructures/auth/token-verifier";
import { RequestContext } from "../context/request-context";
import { AppException } from "../exceptions/app.exception";
import { readRequestHeader } from "./request-header";

export const AUTHORIZATION_HEADER = "authorization";
const BEARER_PREFIX = "Bearer ";

const logger = new Logger("AuthUidGuard");

/** 토큰으로 확인한 인증 주체. 아직 우리 users 행과 연결되지 않았을 수 있다. */
export type RequestWithAuthUid = {
  authUid?: string;
  sid?: string;
};

/**
 * Authorization 헤더의 Bearer 토큰을 검증해 결과를 돌려준다. 요청에 담는 건 가드가 한다.
 *
 * 유저 등록 전에도 쓰이므로 users 조회는 하지 않는다. 등록된 유저까지 필요한
 * 경우는 CurrentUserGuard가 이 결과로 조회를 이어간다.
 */
export async function authenticate(
  request: unknown,
  tokenVerifier: TokenVerifier,
): Promise<VerifiedToken> {
  const header = readRequestHeader(request, AUTHORIZATION_HEADER)?.trim();
  const token = header?.startsWith(BEARER_PREFIX)
    ? header.slice(BEARER_PREFIX.length).trim()
    : undefined;

  if (!token) {
    logAuthFailure(header ? "NOT_BEARER" : "HEADER_MISSING");
    throw new AppException(
      "UNAUTHORIZED",
      "인증 정보가 없습니다.",
      HttpStatus.UNAUTHORIZED,
    );
  }

  try {
    return await tokenVerifier.verify(token);
  } catch (error) {
    logAuthFailure(
      error instanceof AppException ? error.errorCode : "VERIFY_FAILED",
    );
    throw error;
  }
}

/*
 * 401 응답만으로는 클라이언트가 토큰을 못 얻은 것인지(헤더 자체가 없음) 가진
 * 토큰이 거절된 것인지 구분되지 않아, 원인을 클라이언트 쪽에서 재현해야만 했다.
 * 분류만 남기고 토큰 값은 남기지 않는다.
 */
function logAuthFailure(reason: string): void {
  logger.warn({ reason }, "인증 실패");
}

/**
 * 토큰만 검증하고 등록된 유저는 요구하지 않는다.
 * 아직 users 행이 없는 시점의 엔드포인트(유저 등록)에 쓴다.
 */
@Injectable()
export class AuthUidGuard implements CanActivate {
  constructor(private readonly tokenVerifier: TokenVerifier) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithAuthUid>();

    const { uid, sid } = await authenticate(request, this.tokenVerifier);
    Object.assign(request, { authUid: uid, sid } satisfies RequestWithAuthUid);
    RequestContext.setAuthUid(uid);
    return true;
  }
}
