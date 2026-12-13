import { describe, expect, it, mock } from "bun:test";
import type { RecordNotificationInput } from "./notification.repository";
import { NotificationService } from "./notification.service";

const input = {
  recipientId: "u1",
  type: "ROOM_JOINED_SELF" as const,
  typeLabel: "방에 참가했어요",
  targetName: "우리끼리",
  payload: { roomId: "r1" },
};

function makeService(repository: Record<string, unknown> = {}) {
  const repo = {
    record: mock(async (notice: RecordNotificationInput) => ({
      ...notice,
      id: "n1",
    })),
    findPushTokens: mock(() => Promise.resolve(["token-1", "token-2"])),
    ...repository,
  };
  const sendToTokens = mock(() => Promise.resolve());
  const report = mock(() => undefined);
  const service = new NotificationService(
    repo as never,
    { sendToTokens } as never,
    { report } as never,
  );
  return { service, ...repo, sendToTokens, report };
}

describe("NotificationService.recordAndNotify", () => {
  it("기록한 문구 그대로 모든 기기에 보낸다", async () => {
    const { service, record, sendToTokens } = makeService();

    await service.recordAndNotify(input);

    expect(record).toHaveBeenCalledWith(input);
    expect(sendToTokens).toHaveBeenCalledWith(["token-1", "token-2"], {
      title: input.targetName,
      body: input.typeLabel,
      data: { type: input.type, roomId: "r1" },
    });
  });

  it("이미 같은 키로 남아 있으면 발송도 건너뛴다", async () => {
    const { service, sendToTokens } = makeService({
      record: mock(() => Promise.resolve(null)),
    });

    await service.recordAndNotify({ ...input, key: "dup" });

    expect(sendToTokens).not.toHaveBeenCalled();
  });

  it("이관 직전에 생성된 알림은 저장된 회원과 회원 핀으로 보낸다", async () => {
    const payload = { placeId: "place", pinId: "member-pin" };
    const { service, findPushTokens, sendToTokens } = makeService({
      record: mock(async () => ({ id: "n1", recipientId: "member", payload })),
    });
    await service.recordAndNotify({
      ...input,
      type: "PIN_DUPLICATED",
      recipientId: "guest",
      payload: { ...payload, pinId: "guest-pin" },
    });
    expect(findPushTokens).toHaveBeenCalledWith("member");
    expect(sendToTokens).toHaveBeenCalledWith(
      ["token-1", "token-2"],
      expect.objectContaining({
        data: { type: "PIN_DUPLICATED", ...payload },
      }),
    );
  });

  it("inbox: false면 기록하지 않고 발송만 한다 (FR-019 대표 알림)", async () => {
    const { service, record, sendToTokens } = makeService();

    await service.recordAndNotify(input, { inbox: false });

    expect(record).not.toHaveBeenCalled();
    expect(sendToTokens).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["record", "NOTIFICATION_RECORD_FAILED"],
    ["findPushTokens", "NOTIFICATION_PUSH_FAILED"],
  ])("%s가 실패해도 던지지 않고 보고만 한다", async (method, errorCode) => {
    const error = new Error("db down");
    const { service, sendToTokens, report } = makeService({
      [method]: mock(() => Promise.reject(error)),
    });

    await service.recordAndNotify(input);

    expect(sendToTokens).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(error, { errorCode });
  });
});

describe("NotificationService.remindTopCommentedPlaces", () => {
  const target = {
    userId: "u1",
    placeId: "p1",
    pinId: "pin-1",
    placeName: "어니언 성수",
    thumbnailUrl: "https://example.com/0.jpg",
  };

  const makeBatch = (targets: (typeof target)[]) =>
    makeService({
      findTopCommentedPlacePerUser: mock(() => Promise.resolve(targets)),
    });

  it("유저마다 코멘트 최다 장소를 장소 상세 링크로 알린다", async () => {
    const { service, record, sendToTokens } = makeBatch([target]);

    expect(await service.remindTopCommentedPlaces()).toBe(1);
    expect(record).toHaveBeenCalledWith({
      recipientId: "u1",
      type: "TOP_COMMENTED_PLACE",
      typeLabel: "코멘트가 제일 많이 달린 장소에요",
      targetName: "어니언 성수",
      thumbnailUrl: "https://example.com/0.jpg",
      payload: { placeId: "p1", pinId: "pin-1" },
      key: expect.stringMatching(/^TOP_COMMENTED_PLACE:p1:\d{4}-\d{2}-\d{2}$/),
    });
    expect(sendToTokens).toHaveBeenCalledTimes(1);
  });

  it("대상이 청크 크기를 넘어도 전원에게 보낸다", async () => {
    const many = Array.from({ length: 120 }, (_, index) => ({
      ...target,
      userId: `u${index}`,
    }));
    const { service, record } = makeBatch(many);

    expect(await service.remindTopCommentedPlaces()).toBe(120);
    expect(record).toHaveBeenCalledTimes(120);
  });
});
