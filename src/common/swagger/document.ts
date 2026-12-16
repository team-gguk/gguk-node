import type { INestApplication } from "@nestjs/common";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";

export function createApiDocument(app: INestApplication) {
  const swaggerConfig = new DocumentBuilder()
    .setTitle("꾹(GGUK) API")
    .setDescription("꾹(GGUK) backend API documentation")
    .setVersion("1.0.0")
    .addBearerAuth({
      type: "http",
      scheme: "bearer",
      bearerFormat: "JWT",
      description:
        "꾹 access 토큰. 구버전 앱은 Firebase Authentication ID 토큰을 보낸다.",
    })
    .build();

  return SwaggerModule.createDocument(app, swaggerConfig);
}
