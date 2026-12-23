import { expect, it } from "bun:test";
import SwaggerParser from "@apidevtools/swagger-parser";
import { Test } from "@nestjs/testing";
import { AppModule } from "../src/app.module";
import { createApiDocument } from "../src/common/swagger/document";
import { withFakeTokenVerifier } from "./auth";
import { startApp } from "./start-app";

it("서버가 생성한 Swagger 문서가 OpenAPI 3.0 규격을 만족한다", async () => {
  const { app } = await startApp(
    withFakeTokenVerifier(Test.createTestingModule({ imports: [AppModule] })),
  );

  try {
    const document = createApiDocument(app);
    expect(document.openapi).toStartWith("3.0.");
    // 실제 응답과 같은 JSON으로 직렬화한 뒤 검증한다.
    await SwaggerParser.validate(JSON.parse(JSON.stringify(document)), {
      resolve: { external: false },
    });
  } finally {
    await app.close();
  }
});
