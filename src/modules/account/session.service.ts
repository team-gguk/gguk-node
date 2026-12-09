import { Injectable, NotImplementedException } from "@nestjs/common";
import type { TokenPair } from "./account.type";

@Injectable()
export class SessionService {
  /**
   * 새 세션을 만든다. refresh 토큰은 게스트 1년, 그 밖에는 90일 유효하다.
   * replaceSid를 주면 그 세션을 폐기하고 푸시 토큰을 새 세션으로 옮긴다.
   */
  async issue(_authUid: string, _replaceSid?: string): Promise<TokenPair> {
    throw new NotImplementedException();
  }

  /** 탈퇴할 때 모든 기기의 세션을 폐기한다. */
  async revokeAll(_authUid: string): Promise<void> {
    throw new NotImplementedException();
  }
}
