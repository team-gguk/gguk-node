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

it("HTTP 상태와 하위 네트워크 진단 정보만 보존한다", () => {
  class ConnectionError extends Error {}
  const cause = Object.assign(new ConnectionError("connect failed"), {
    syscall: "connect",
    errno: -61,
    port: 5432,
    address: "SECRET_ADDRESS",
    hostname: "SECRET_HOST",
  });
  const failure = Object.assign(new Error("failed", { cause }), {
    status: 502,
    statusCode: 503,
    query: "SECRET_QUERY",
    params: ["SECRET_PARAM"],
  });
  const result = serializeLogError(failure);
  expect(result).toMatchObject({
    status: 502,
    statusCode: 503,
    cause: {
      type: "ConnectionError",
      syscall: "connect",
      errno: -61,
      port: 5432,
    },
  });
  expect(JSON.stringify(result)).not.toContain("SECRET_");
});
