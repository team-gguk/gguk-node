import { createParamDecorator, type ExecutionContext } from "@nestjs/common";
import type { RequestWithAuthUid } from "../guards/auth-uid.guard";

/** 꾹 토큰의 세션 ID를 꺼낸다. Firebase 토큰으로 요청하면 null이다. */
export const SessionId = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string | null =>
    context.switchToHttp().getRequest<RequestWithAuthUid>().sid ?? null,
);
