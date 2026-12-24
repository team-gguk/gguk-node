import { expect, it } from "bun:test";
import pinoHttp from "pino-http";
import { serializeLogError } from "./error-serializer";

it("실제 Pino HTTP 로그는 중첩 원인 코드와 필드 경로만 보존하고 응답/헤더를 제외한다", () => {
  let log = "";
  const logger = pinoHttp(
    { serializers: { err: serializeLogError } },
    {
      write: (line: string) => {
        log += line;
      },
    },
  ).logger;
  const leaf = Object.assign(new Error("DNS lookup failed"), {
    code: "ENOTFOUND",
    response: "SECRET_RESPONSE",
    headers: { authorization: "SECRET_KEY" },
  });
  const badSchema = Object.assign(new Error("Invalid schema"), {
    fieldPaths: ["documents.0.id"],
    issues: [{ input: "SECRET_INPUT" }],
  });
  logger.warn({
    err: new Error("failed", { cause: new AggregateError([leaf, badSchema]) }),
  });
  const recorded = JSON.parse(log);
  expect(recorded.err.cause.aggregateErrors[0].code).toBe("ENOTFOUND");
  expect(recorded.err.cause.aggregateErrors[1].fieldPaths).toEqual([
    "documents.0.id",
  ]);
  expect(log).not.toContain("SECRET_");
});
