import { Controller, Get, ServiceUnavailableException } from "@nestjs/common";
import { ApiOkResponse, ApiTags } from "@nestjs/swagger";
import { HealthCheck, HealthCheckService } from "@nestjs/terminus";
import { ApiError } from "../common/swagger/error-response";
import type { SchemaObject } from "../common/swagger/schema";
import { DbKeepAliveService } from "./db-keep-alive.service";
import { DrizzleHealthIndicator } from "./drizzle.health-indicator";

const status = { type: "string", enum: ["ok"] };
const database = {
  type: "object",
  properties: {
    database: {
      type: "object",
      properties: { status: { type: "string", enum: ["up"] } },
    },
  },
};

function healthResponse(
  properties: Record<string, SchemaObject>,
): SchemaObject {
  return {
    type: "object",
    required: ["data"],
    properties: {
      data: { type: "object", required: Object.keys(properties), properties },
    },
  };
}

@ApiTags("health")
@Controller("health")
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly drizzle: DrizzleHealthIndicator,
    private readonly dbKeepAlive: DbKeepAliveService,
  ) {}

  @Get()
  // Terminus 기본 문서는 서버의 응답 래퍼와 예외 필터를 반영하지 않는다.
  @HealthCheck({ noCache: true, swaggerDocumentation: false })
  @ApiOkResponse({
    schema: healthResponse({
      status,
      info: database,
      error: { type: "object" },
      details: database,
    }),
  })
  @ApiError(503, "INTERNAL_SERVER_ERROR")
  check() {
    return this.health.check([() => this.drizzle.pingCheck("database")]);
  }

  @Get("keep-alive")
  @ApiOkResponse({ schema: healthResponse({ status }) })
  @ApiError(503, "INTERNAL_SERVER_ERROR")
  async keepAlive() {
    const ok = await this.dbKeepAlive.ping();
    if (!ok) {
      throw new ServiceUnavailableException("Database keep-alive failed");
    }
    return { status: "ok" };
  }
}
