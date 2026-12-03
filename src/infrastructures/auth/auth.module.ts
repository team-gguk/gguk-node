import { Module } from "@nestjs/common";
import { FirebaseModule } from "../firebase/firebase.module";
import { AccessTokenService } from "./access-token.service";
import { FirebaseTokenVerifier } from "./firebase-token-verifier";
import { MigratingTokenVerifier } from "./migrating-token-verifier";
import { TokenVerifier } from "./token-verifier";

@Module({
  imports: [FirebaseModule],
  providers: [
    AccessTokenService,
    FirebaseTokenVerifier,
    { provide: TokenVerifier, useClass: MigratingTokenVerifier },
  ],
  exports: [TokenVerifier, AccessTokenService, FirebaseTokenVerifier],
})
export class AuthModule {}
