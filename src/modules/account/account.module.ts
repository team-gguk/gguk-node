import { Module } from "@nestjs/common";
import { AuthUidGuard } from "../../common/guards/auth-uid.guard";
import { CurrentUserGuard } from "../../common/guards/current-user.guard";
import { AuthModule } from "../../infrastructures/auth/auth.module";
import { DatabaseModule } from "../../infrastructures/db/database.module";
import { SocialModule } from "../../infrastructures/social/social.module";
import { AccountController } from "./account.controller";
import { AuthController } from "./auth.controller";
import { SessionModule } from "./session.module";

@Module({
  imports: [AuthModule, DatabaseModule, SessionModule, SocialModule],
  controllers: [AuthController, AccountController],
  providers: [AuthUidGuard, CurrentUserGuard],
})
export class AccountModule {}
