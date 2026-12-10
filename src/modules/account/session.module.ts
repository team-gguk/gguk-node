import { Module } from "@nestjs/common";
import { AuthModule } from "../../infrastructures/auth/auth.module";
import { DatabaseModule } from "../../infrastructures/db/database.module";
import { SessionRepository } from "./session.repository";
import { SessionService } from "./session.service";

// UserModule도 쓰므로 AccountModule과 나눠 순환 참조를 피한다.
@Module({
  imports: [AuthModule, DatabaseModule],
  providers: [SessionService, SessionRepository],
  exports: [SessionService],
})
export class SessionModule {}
