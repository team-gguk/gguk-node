import {
  type MiddlewareConsumer,
  Module,
  type NestModule,
  RequestMethod,
} from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { TerminusModule } from "@nestjs/terminus";
import { LoggerModule } from "nestjs-pino";
import { RequestContext } from "./common/context/request-context";
import { serializeLogError } from "./common/logging/error-serializer";
import { LoggingMiddleware } from "./common/middlewares/logging.middleware";
import { validateEnv } from "./config/env.schema";
import { DbKeepAliveService } from "./health/db-keep-alive.service";
import { DrizzleHealthIndicator } from "./health/drizzle.health-indicator";
import { HealthController } from "./health/health.controller";
import { DatabaseModule } from "./infrastructures/db/database.module";
import { SentryModule } from "./infrastructures/sentry/sentry.module";
import { AccountModule } from "./modules/account/account.module";
import { AppLinkModule } from "./modules/app-link/app-link.module";
import { CardModule } from "./modules/card/card.module";
import { CommentModule } from "./modules/comment/comment.module";
import { InvitationModule } from "./modules/invitation/invitation.module";
import { NotificationModule } from "./modules/notification/notification.module";
import { PinModule } from "./modules/pin/pin.module";
import { PlaceModule } from "./modules/place/place.module";
import { RoomModule } from "./modules/room/room.module";
import { UserModule } from "./modules/user/user.module";

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
    }),
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        pinoHttp: {
          serializers: { err: serializeLogError },
          transport:
            config.get("NODE_ENV") !== "production"
              ? { target: "pino-pretty", options: { singleLine: true } }
              : undefined,
          redact: ["req.headers.authorization"],
          mixin: () => RequestContext.logFields(),
        },
        exclude: [{ method: RequestMethod.ALL, path: "*" }],
      }),
    }),
    DatabaseModule,
    TerminusModule,
    SentryModule,
    CommentModule,
    PlaceModule,
    InvitationModule,
    PinModule,
    RoomModule,
    UserModule,
    AccountModule,
    CardModule,
    NotificationModule,
    AppLinkModule,
  ],
  controllers: [HealthController],
  providers: [DrizzleHealthIndicator, DbKeepAliveService],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(LoggingMiddleware)
      .forRoutes({ path: "*", method: RequestMethod.ALL });
  }
}
