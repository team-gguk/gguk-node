import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { and, count, eq, inArray, isNull } from "drizzle-orm";
import { AppModule } from "../../../src/app.module";
import { DatabaseService } from "../../../src/infrastructures/db/database.service";
import { SessionService } from "../../../src/modules/account/session.service";
import { CommentRepository } from "../../../src/modules/comment/comment.repository";
import { PinRepository } from "../../../src/modules/pin/pin.repository";
import { pins } from "../../../src/modules/pin/pin.schema";
import { pinAccesses } from "../../../src/modules/pin/pin-access.schema";
import { pinComments } from "../../../src/modules/pin/pin-comment.schema";
import { places } from "../../../src/modules/place/place.schema";
import { classifyPlaceCategory } from "../../../src/modules/place/place.util";
import { rooms } from "../../../src/modules/room/room.schema";
import { roomMembers } from "../../../src/modules/room/room-member.schema";
import { sources } from "../../../src/modules/source/source.schema";
import { users } from "../../../src/modules/user/user.schema";
import { authHeaders, withFakeTokenVerifier } from "../../auth";
import { startApp } from "../../start-app";

let app: INestApplication;
let baseUrl: string;
let db: DatabaseService["db"];

const memberAuthUid = `e2e-pin-member-${randomUUID()}`;
const outsiderAuthUid = `e2e-pin-outsider-${randomUUID()}`;
let memberId: string;
let roomAId: string;
let roomBId: string;
let outsiderRoomId: string;
let firstPinId: string;
let secondPinId: string;
let thirdPinId: string;
let placeIds: string[] = [];
const sourceUrl = `https://www.instagram.com/p/e2e-${randomUUID()}/`;

function api(
  path: string,
  authUid: string,
  init: RequestInit = {},
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      ...authHeaders(authUid),
      "Content-Type": "application/json",
      ...init.headers,
    },
  });
}

beforeAll(async () => {
  ({ app, baseUrl } = await startApp(
    withFakeTokenVerifier(Test.createTestingModule({ imports: [AppModule] })),
  ));
  db = app.get(DatabaseService).db;

  // 핀 생성(링크 분석)·방 합류 API는 별도 소관이라 전부 시드로 구성한다
  const seededUsers = await db
    .insert(users)
    .values([
      { authUid: memberAuthUid, nickname: "핀러버" },
      { authUid: outsiderAuthUid, nickname: "외부인" },
    ])
    .returning({ id: users.id });
  memberId = seededUsers[0]?.id as string;
  const outsiderId = seededUsers[1]?.id as string;

  const seededRooms = await db
    .insert(rooms)
    .values(
      [
        { ownerId: memberId, name: "핀 방 A" },
        { ownerId: memberId, name: "핀 방 B" },
        { ownerId: outsiderId, name: "남의 방" },
      ].map((room) => ({
        ...room,
        type: "shared" as const,
        color: "gray",
      })),
    )
    .returning({ id: rooms.id });
  roomAId = seededRooms[0]?.id as string;
  roomBId = seededRooms[1]?.id as string;
  outsiderRoomId = seededRooms[2]?.id as string;

  await db.insert(roomMembers).values([
    { roomId: roomAId, userId: memberId },
    { roomId: roomBId, userId: memberId },
    { roomId: outsiderRoomId, userId: outsiderId },
  ]);

  const placeDefs = [
    {
      name: "장소 0 (카페)",
      category: "음식점 > 카페 > 디저트카페",
      lat: 37.5445,
      lng: 127.0559,
    },
    {
      name: "장소 1 (식당)",
      category: "음식점 > 한식 > 고기구이",
      lat: 37.5545,
      lng: 127.0559,
    },
    {
      name: "장소 2 (기타)",
      category: "가정,생활 > 문구,사무용품",
      lat: 37.5645,
      lng: 127.0559,
    },
  ];

  const seededPlaces = await db
    .insert(places)
    .values(
      placeDefs.map((def, n) => ({
        provider: "kakao" as const,
        providerPlaceId: `e2e-place-${randomUUID()}`,
        name: def.name,
        category: def.category,
        // 운영에서는 place upsert가 채우는 값이라 픽스처도 같은 분류기를 쓴다.
        categoryGroup: classifyPlaceCategory(def.category),
        address: "서울 성동구 상원4길 10",
        lat: def.lat,
        lng: def.lng,
        externalUrl: "https://place.map.kakao.com/123",
      })),
    )
    .returning({ id: places.id });
  placeIds = seededPlaces.map((p) => p.id);

  const [source] = await db
    .insert(sources)
    .values({ type: "instagram", originalUrl: sourceUrl })
    .returning({ id: sources.id });

  const now = Date.now();
  const seededPins = await db
    .insert(pins)
    .values(
      placeIds.map((placeId, index) => ({
        roomId: roomAId,
        placeId,
        sourceId: index === 0 ? (source?.id as string) : null,
        createdBy: memberId,
        images: [`https://img.example.com/${index}.jpg`],
        // Pin 0: 3일 전, Pin 1: 2일 전, Pin 2: 1일 전
        createdAt: new Date(now - (3 - index) * 86_400_000),
      })),
    )
    .returning({ id: pins.id });
  firstPinId = seededPins[0]?.id as string;
  secondPinId = seededPins[1]?.id as string;
  thirdPinId = seededPins[2]?.id as string;

  // Pin 0에 코멘트 2개 추가 (commented 정렬 1위용)
  await db.insert(pinComments).values([
    { pinId: firstPinId, createdBy: memberId, content: "댓글 1" },
    { pinId: firstPinId, createdBy: memberId, content: "댓글 2" },
  ]);

  // Pin 2에 접근 기록 추가 (오늘 열람 -> staleness가 오늘이 되어 ggukPick 최후순위로 밀림)
  await db.insert(pinAccesses).values({
    pinId: thirdPinId,
    userId: memberId,
    createdAt: new Date(now),
  });
});

afterAll(async () => {
  await app.close();
});

describe("계정 변경 중 핀 쓰기", () => {
  it("멤버십 조회 후 종료된 프로필의 복제·코멘트 작성 및 삭제·조회 기록을 차단한다", async () => {
    const [writer] = await db
      .insert(users)
      .values({ authUid: randomUUID(), nickname: "작성자" })
      .returning();
    const [original, destination] = await db
      .insert(rooms)
      .values(
        ["공동방", "복제할 방"].map((name) => ({
          ownerId: writer.id,
          type: "shared" as const,
          name,
          color: "gray",
        })),
      )
      .returning();
    await db.insert(roomMembers).values(
      [original, destination].map((room) => ({
        roomId: room.id,
        userId: writer.id,
      })),
    );
    const [pin] = await db
      .insert(pins)
      .values({
        roomId: original.id,
        placeId: placeIds[0],
        createdBy: writer.id,
      })
      .returning();
    const [comment] = await db
      .insert(pinComments)
      .values({
        pinId: pin.id,
        createdBy: writer.id,
        content: "남겨 둔 기록",
      })
      .returning();
    const comments = app.get(CommentRepository);
    const repository = app.get(PinRepository);
    const source = await repository.findActiveByIdForUser(pin.id, writer.id);
    if (!source?.memberRoomType) throw new Error("활성 멤버가 필요합니다.");

    await db
      .update(users)
      .set({ deletedAt: new Date() })
      .where(eq(users.id, writer.id));
    const rejected = { errorCode: "USER_NOT_REGISTERED" };
    await expect(
      repository.duplicateToRooms(writer.id, source, [destination.id]),
    ).rejects.toMatchObject(rejected);
    await expect(
      repository.insertAccess(pin.id, writer.id),
    ).rejects.toMatchObject(rejected);
    await expect(
      comments.create(pin.id, writer.id, "한 줄", writer),
    ).rejects.toMatchObject(rejected);
    await expect(
      comments.softDelete(pin.id, comment.id, writer.id),
    ).rejects.toMatchObject(rejected);
    expect(
      await db.$count(
        pinComments,
        and(eq(pinComments.id, comment.id), isNull(pinComments.deletedAt)),
      ),
    ).toBe(1);
  });
});

describe("핀 목록 조회", () => {
  it("roomId 없이 조회하면 내 모든 활성 방의 핀만 반환한다", async () => {
    const placeId = placeIds[0];
    if (!placeId) {
      throw new Error("전체 방 조회용 장소 시드가 없습니다.");
    }
    const seededPins = await db
      .insert(pins)
      .values([
        {
          roomId: roomBId,
          placeId,
          createdBy: memberId,
        },
        {
          roomId: outsiderRoomId,
          placeId,
          createdBy: memberId,
        },
      ])
      .returning({ id: pins.id });
    const roomBPinId = seededPins[0]?.id;
    const outsiderPinId = seededPins[1]?.id;
    if (!roomBPinId || !outsiderPinId) {
      throw new Error("전체 방 조회용 핀 시드에 실패했습니다.");
    }

    const response = await api("/api/v1/pins", memberAuthUid);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Array<{ id: string }> };
    const ids = body.data.map((pin) => pin.id);
    expect(ids).toContain(roomBPinId);
    expect(ids).not.toContain(outsiderPinId);

    await db.delete(pins).where(
      inArray(
        pins.id,
        seededPins.map((pin) => pin.id),
      ),
    );
  });

  it("page/pageSize 미지정 시 전체를 반환하고 pagination이 없다", async () => {
    const response = await api(`/api/v1/pins?roomId=${roomAId}`, memberAuthUid);

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<Record<string, unknown>>;
      pagination?: unknown;
    };
    expect(body.data).toHaveLength(3);
    expect(body.pagination).toBeUndefined();

    const pin = body.data.find((p) => p.id === firstPinId) as Record<
      string,
      // biome-ignore lint/suspicious/noExplicitAny: 테스트 응답 검사
      any
    >;
    expect(pin.place.mapUrl).toBe("https://place.map.kakao.com/123");
    expect(pin.place).not.toContainKey("images");
    expect(pin.images).toHaveLength(1);
    expect(pin.createdBy.userId).toBe(memberId);
    expect(pin.createdBy.nickname).toBe("핀러버");
    expect(pin.commentCount).toBe(2);
  });

  it("기본 정렬(sort=all 및 sort=latest)은 최신 저장순으로 반환한다", async () => {
    const response = await api(
      `/api/v1/pins?roomId=${roomAId}&sort=latest`,
      memberAuthUid,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ id: string }>;
    };
    // Pin 2(1일 전) > Pin 1(2일 전) > Pin 0(3일 전)
    expect(body.data.map((p) => p.id)).toEqual([
      thirdPinId,
      secondPinId,
      firstPinId,
    ]);
  });

  it("sort=ggukPick은 오래 들여다보지 않은 순서로 반환한다", async () => {
    const response = await api(
      `/api/v1/pins?roomId=${roomAId}&sort=ggukPick`,
      memberAuthUid,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ id: string }>;
    };
    // Pin 0(3일 전 미열람) > Pin 1(2일 전 미열람) > Pin 2(오늘 열람)
    expect(body.data.map((p) => p.id)).toEqual([
      firstPinId,
      secondPinId,
      thirdPinId,
    ]);
  });

  it("sort=distance는 요청 좌표와 가까운 순서로 반환한다", async () => {
    // Pin 2 좌표: (37.5645, 127.0559) 바로 근처에서 조회
    const response = await api(
      `/api/v1/pins?roomId=${roomAId}&sort=distance&lat=37.5645&lng=127.0559`,
      memberAuthUid,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ id: string }>;
    };
    // Pin 2 (거리 0m) > Pin 1 (약 1.1km) > Pin 0 (약 2.2km)
    expect(body.data.map((p) => p.id)).toEqual([
      thirdPinId,
      secondPinId,
      firstPinId,
    ]);
  });

  it("sort=distance인데 lat/lng가 없으면 400 에러를 반환한다", async () => {
    const response = await api(
      `/api/v1/pins?roomId=${roomAId}&sort=distance`,
      memberAuthUid,
    );
    expect(response.status).toBe(400);
  });

  it("sort=commented는 코멘트가 많은 순서로 반환한다", async () => {
    const response = await api(
      `/api/v1/pins?roomId=${roomAId}&sort=commented`,
      memberAuthUid,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ id: string; commentCount: number }>;
    };
    // Pin 0(코멘트 2개) > Pin 2(최신, 0개) > Pin 1(0개)
    expect(body.data[0]?.id).toBe(firstPinId);
    expect(body.data[0]?.commentCount).toBe(2);
    expect(body.data.find((pin) => pin.id === secondPinId)?.commentCount).toBe(
      0,
    );
  });

  it("category=cafe는 카페 장소만 필터링한다", async () => {
    const response = await api(
      `/api/v1/pins?roomId=${roomAId}&category=cafe`,
      memberAuthUid,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ id: string; place: { category: string } }>;
    };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]?.id).toBe(firstPinId);
    expect(body.data[0]?.place.category).toContain("카페");
  });

  it("category=restaurant는 카페를 제외한 음식점 장소만 필터링한다", async () => {
    const response = await api(
      `/api/v1/pins?roomId=${roomAId}&category=restaurant`,
      memberAuthUid,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ id: string; place: { category: string } }>;
    };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]?.id).toBe(secondPinId);
    expect(body.data[0]?.place.category).toContain("한식");
  });

  it("category=all은 모든 카테고리를 반환한다", async () => {
    const response = await api(
      `/api/v1/pins?roomId=${roomAId}&category=all`,
      memberAuthUid,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ id: string }>;
    };
    expect(body.data).toHaveLength(3);
  });

  it("페이지네이션을 지정하면 pagination 메타가 함께 온다", async () => {
    const first = await api(
      `/api/v1/pins?roomId=${roomAId}&page=0&pageSize=2`,
      memberAuthUid,
    );
    const firstBody = (await first.json()) as {
      data: unknown[];
      pagination: { page: number; pageSize: number; hasNext: boolean };
    };
    expect(firstBody.data).toHaveLength(2);
    expect(firstBody.pagination).toEqual({
      page: 0,
      pageSize: 2,
      hasNext: true,
    });

    const second = await api(
      `/api/v1/pins?roomId=${roomAId}&page=1&pageSize=2`,
      memberAuthUid,
    );
    const secondBody = (await second.json()) as {
      data: unknown[];
      pagination: { hasNext: boolean };
    };
    expect(secondBody.data).toHaveLength(1);
    expect(secondBody.pagination.hasNext).toBe(false);
  });

  it("Google provider 장소의 미매핑 카테고리(bar)는 전체(all)에서만 보인다", async () => {
    const [googlePlace] = await db
      .insert(places)
      .values({
        provider: "google",
        providerPlaceId: `google-bar-${randomUUID()}`,
        name: "구글 루프탑 바",
        category: "bar",
        categoryGroup: classifyPlaceCategory("bar"),
        address: "서울 강남구 테헤란로 1",
        lat: 37.5,
        lng: 127.0,
      })
      .returning();
    const [googlePin] = await db
      .insert(pins)
      .values({
        roomId: roomAId,
        placeId: googlePlace!.id,
        createdBy: memberId,
      })
      .returning();

    const allRes = await api(
      `/api/v1/pins?roomId=${roomAId}&category=all`,
      memberAuthUid,
    );
    const allBody = (await allRes.json()) as { data: Array<{ id: string }> };
    expect(allBody.data.some((p) => p.id === googlePin!.id)).toBe(true);

    const cafeRes = await api(
      `/api/v1/pins?roomId=${roomAId}&category=cafe`,
      memberAuthUid,
    );
    const cafeBody = (await cafeRes.json()) as { data: Array<{ id: string }> };
    expect(cafeBody.data.some((p) => p.id === googlePin!.id)).toBe(false);

    const restRes = await api(
      `/api/v1/pins?roomId=${roomAId}&category=restaurant`,
      memberAuthUid,
    );
    const restBody = (await restRes.json()) as { data: Array<{ id: string }> };
    expect(restBody.data.some((p) => p.id === googlePin!.id)).toBe(false);

    await db.delete(pins).where(eq(pins.id, googlePin!.id));
    await db.delete(places).where(eq(places.id, googlePlace!.id));
  });

  it("soft-deleted 핀은 목록에서 격리되어 보이지 않는다", async () => {
    const [deletedPin] = await db
      .insert(pins)
      .values({
        roomId: roomAId,
        placeId: placeIds[0]!,
        createdBy: memberId,
        deletedAt: new Date(),
      })
      .returning();

    const res = await api(`/api/v1/pins?roomId=${roomAId}`, memberAuthUid);
    const body = (await res.json()) as { data: Array<{ id: string }> };
    expect(body.data.some((p) => p.id === deletedPin!.id)).toBe(false);

    await db.delete(pins).where(eq(pins.id, deletedPin!.id));
  });

  it("soft-deleted 코멘트는 commented 정렬 카운트에서 제외된다", async () => {
    const delComments = await db
      .insert(pinComments)
      .values(
        [1, 2, 3, 4, 5].map((i) => ({
          pinId: secondPinId,
          createdBy: memberId,
          content: `삭제된 코멘트 ${i}`,
          deletedAt: new Date(),
        })),
      )
      .returning();

    try {
      const res = await api(
        `/api/v1/pins?roomId=${roomAId}&sort=commented`,
        memberAuthUid,
      );
      const body = (await res.json()) as {
        data: Array<{ id: string; commentCount: number }>;
      };
      expect(body.data[0]?.id).toBe(firstPinId);
      expect(
        body.data.find((pin) => pin.id === secondPinId)?.commentCount,
      ).toBe(0);

      const detailRes = await api(`/api/v1/pins/${secondPinId}`, memberAuthUid);
      expect(detailRes.status).toBe(200);
      const detailBody = (await detailRes.json()) as {
        data: { commentCount: number };
      };
      expect(detailBody.data.commentCount).toBe(0);
    } finally {
      await db.delete(pinComments).where(
        inArray(
          pinComments.id,
          delComments.map((c) => c.id),
        ),
      );
    }
  });

  it("방 멤버가 아니면 403", async () => {
    const response = await api(
      `/api/v1/pins?roomId=${roomAId}`,
      outsiderAuthUid,
    );
    expect(response.status).toBe(403);
  });
});

describe("핀 상세 조회", () => {
  it("장소 전체 정보와 출처 링크를 반환한다", async () => {
    const response = await api(`/api/v1/pins/${firstPinId}`, memberAuthUid);

    expect(response.status).toBe(200);
    const { data } = (await response.json()) as {
      // biome-ignore lint/suspicious/noExplicitAny: 테스트 응답 검사
      data: Record<string, any>;
    };
    expect(data.sourceUrl).toBe(sourceUrl);
    expect(data.place.provider).toBe("kakao");
    expect(data.place.address).toBe("서울 성동구 상원4길 10");
    expect(data.commentCount).toBe(2);
  });

  it("없는 핀은 404", async () => {
    const response = await api(`/api/v1/pins/${randomUUID()}`, memberAuthUid);
    expect(response.status).toBe(404);
  });

  it("핀이 속한 방의 멤버가 아니면 403", async () => {
    const response = await api(`/api/v1/pins/${firstPinId}`, outsiderAuthUid);
    expect(response.status).toBe(403);
  });
});

describe("다른 방에 핀 복제", () => {
  it("대상 방을 11개 선택해도 대상 방 조회까지 진행한다", async () => {
    const response = await api(
      `/api/v1/pins/${firstPinId}/duplicate`,
      memberAuthUid,
      {
        method: "POST",
        body: JSON.stringify({
          roomIds: Array.from({ length: 11 }, randomUUID),
        }),
      },
    );

    expect(response.status).toBe(404);
  });

  it("대상 방에 핀이 복제된다", async () => {
    // 원본 핀의 게시물 이미지가 복제본에 물려지는지 함께 검증한다
    const response = await api(
      `/api/v1/pins/${firstPinId}/duplicate`,
      memberAuthUid,
      { method: "POST", body: JSON.stringify({ roomIds: [roomBId] }) },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { ok: true } });

    const list = await api(`/api/v1/pins?roomId=${roomBId}`, memberAuthUid);
    const body = (await list.json()) as {
      // biome-ignore lint/suspicious/noExplicitAny: 테스트 응답 검사
      data: Array<Record<string, any>>;
    };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]?.place.id).toBe(placeIds[0]);

    const [copied] = await db
      .select({ images: pins.images })
      .from(pins)
      .where(eq(pins.roomId, roomBId));
    // 원본(Pin 0) 시드의 이미지가 그대로 복사된다
    expect(copied?.images).toEqual(["https://img.example.com/0.jpg"]);
  });

  it("대상 방 중 하나라도 같은 장소가 있으면 409로 전체 거절한다", async () => {
    const response = await api(
      `/api/v1/pins/${firstPinId}/duplicate`,
      memberAuthUid,
      { method: "POST", body: JSON.stringify({ roomIds: [roomBId] }) },
    );

    expect(response.status).toBe(409);
    const body = (await response.json()) as { errorCode: string };
    expect(body.errorCode).toBe("DUPLICATE_PIN_IN_ROOM");
  });

  it("멤버가 아닌 방으로의 복제는 403", async () => {
    const response = await api(
      `/api/v1/pins/${firstPinId}/duplicate`,
      memberAuthUid,
      { method: "POST", body: JSON.stringify({ roomIds: [outsiderRoomId] }) },
    );
    expect(response.status).toBe(403);
  });
});

describe("핀 접근 기록", () => {
  it("접근마다 행이 추가된다 (append-only)", async () => {
    for (let i = 0; i < 2; i++) {
      const response = await api(
        `/api/v1/pins/${firstPinId}/accesses`,
        memberAuthUid,
        { method: "POST" },
      );
      expect(response.status).toBe(200);
    }

    const [row] = await db
      .select({ value: count() })
      .from(pinAccesses)
      .where(eq(pinAccesses.pinId, firstPinId));
    expect(row?.value).toBe(2);
  });
});

describe("장소(핀) 삭제", () => {
  it("방 멤버가 핀을 삭제하면 soft delete되고 목록에서 사라진다", async () => {
    // 삭제 전용 장소, 핀 및 코멘트 추가
    const [delPlace] = await db
      .insert(places)
      .values({
        provider: "kakao",
        providerPlaceId: `e2e-del-place-${randomUUID()}`,
        name: "삭제 테스트 장소",
        address: "서울시 강남구",
        category: "음식점 > 카페",
        categoryGroup: "cafe",
        lat: 37.5,
        lng: 127.0,
      })
      .returning();

    const [targetPin] = await db
      .insert(pins)
      .values({
        roomId: roomAId,
        placeId: delPlace?.id ?? "",
        createdBy: memberId,
      })
      .returning();
    const pinId = targetPin?.id ?? "";

    const [comment] = await db
      .insert(pinComments)
      .values({
        pinId,
        createdBy: memberId,
        content: "삭제될 코멘트",
      })
      .returning();
    const commentId = comment?.id ?? "";

    // 삭제 전 목록에 있는지 확인
    const beforeList = await api(
      `/api/v1/pins?roomId=${roomAId}`,
      memberAuthUid,
    );
    const beforeBody = (await beforeList.json()) as {
      data: Array<{ id: string }>;
    };
    expect(beforeBody.data.some((p) => p.id === pinId)).toBe(true);

    // DELETE 요청
    const deleteRes = await api(`/api/v1/pins/${pinId}`, memberAuthUid, {
      method: "DELETE",
    });
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({ data: { ok: true } });

    // 삭제 후 목록에서 제외 확인
    const afterList = await api(
      `/api/v1/pins?roomId=${roomAId}`,
      memberAuthUid,
    );
    const afterBody = (await afterList.json()) as {
      data: Array<{ id: string }>;
    };
    expect(afterBody.data.some((p) => p.id === pinId)).toBe(false);

    // DB에서 pin과 comment의 deletedAt이 설정되었는지 확인
    const [pinRow] = await db.select().from(pins).where(eq(pins.id, pinId));
    expect(pinRow?.deletedAt).not.toBeNull();

    const [commentRow] = await db
      .select()
      .from(pinComments)
      .where(eq(pinComments.id, commentId));
    expect(commentRow?.deletedAt).not.toBeNull();
  });

  it("이미 삭제되었거나 존재하지 않는 핀은 404를 반환한다", async () => {
    const fakePinId = randomUUID();
    const response = await api(`/api/v1/pins/${fakePinId}`, memberAuthUid, {
      method: "DELETE",
    });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { errorCode: string };
    expect(body.errorCode).toBe("PIN_NOT_FOUND");
  });

  it("같은 핀을 두 번 삭제하면 두 번째 요청은 404를 반환한다", async () => {
    const [dupPlace] = await db
      .insert(places)
      .values({
        provider: "kakao",
        providerPlaceId: `e2e-dup-del-${randomUUID()}`,
        name: "중복 삭제 테스트 장소",
        address: "서울시 강남구",
        lat: 37.5,
        lng: 127.0,
      })
      .returning();

    const [testPin] = await db
      .insert(pins)
      .values({
        roomId: roomAId,
        placeId: dupPlace?.id ?? "",
        createdBy: memberId,
      })
      .returning();
    const pinId = testPin?.id ?? "";

    // 1차 삭제: 200
    const res1 = await api(`/api/v1/pins/${pinId}`, memberAuthUid, {
      method: "DELETE",
    });
    expect(res1.status).toBe(200);

    // 2차 삭제 (이미 삭제된 핀): 404
    const res2 = await api(`/api/v1/pins/${pinId}`, memberAuthUid, {
      method: "DELETE",
    });
    expect(res2.status).toBe(404);
    const body2 = (await res2.json()) as { errorCode: string };
    expect(body2.errorCode).toBe("PIN_NOT_FOUND");
  });

  it("핀 삭제 후 같은 장소를 해당 방에 다시 저장할 수 있다 (partial unique index 검증)", async () => {
    const [rePlace] = await db
      .insert(places)
      .values({
        provider: "kakao",
        providerPlaceId: `e2e-re-add-${randomUUID()}`,
        name: "재등록 테스트 장소",
        address: "서울시 마포구",
        lat: 37.55,
        lng: 126.92,
      })
      .returning();
    const placeId = rePlace?.id ?? "";

    // 최초 핀 추가 및 삭제
    const [firstPin] = await db
      .insert(pins)
      .values({
        roomId: roomAId,
        placeId,
        createdBy: memberId,
      })
      .returning();
    const firstPinId = firstPin?.id ?? "";

    const delRes = await api(`/api/v1/pins/${firstPinId}`, memberAuthUid, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);

    // 삭제된 후 같은 방에 같은 placeId로 새 핀 생성 성공 (유니크 제약 충돌 없음)
    const [secondPin] = await db
      .insert(pins)
      .values({
        roomId: roomAId,
        placeId,
        createdBy: memberId,
      })
      .returning();
    expect(secondPin?.id).toBeDefined();

    // 목록에 새 핀이 조회됨
    const listRes = await api(`/api/v1/pins?roomId=${roomAId}`, memberAuthUid);
    const listBody = (await listRes.json()) as { data: Array<{ id: string }> };
    expect(listBody.data.some((p) => p.id === secondPin?.id)).toBe(true);
  });

  it("삭제된 핀에 코멘트 작성 시 404를 반환한다 (동시성 안전)", async () => {
    const [cmtPlace] = await db
      .insert(places)
      .values({
        provider: "kakao",
        providerPlaceId: `e2e-cmt-del-${randomUUID()}`,
        name: "코멘트 삭제 경합 장소",
        address: "서울시 성동구",
        lat: 37.54,
        lng: 127.05,
      })
      .returning();

    const [cmtPin] = await db
      .insert(pins)
      .values({
        roomId: roomAId,
        placeId: cmtPlace?.id ?? "",
        createdBy: memberId,
      })
      .returning();
    const pinId = cmtPin?.id ?? "";

    // 핀 삭제
    await api(`/api/v1/pins/${pinId}`, memberAuthUid, { method: "DELETE" });

    // 삭제된 핀에 코멘트 작성 시도 -> 404
    const res = await api(`/api/v1/pins/${pinId}/comments`, memberAuthUid, {
      method: "POST",
      body: JSON.stringify({ content: "삭제된 핀에 코멘트 달기 시도" }),
    });
    expect(res.status).toBe(404);
  });

  it("삭제 요청과 코멘트 작성 요청이 동시에 실행되어도 활성 코멘트가 남지 않는다 (동시성 잠금 검증)", async () => {
    const [racePlace] = await db
      .insert(places)
      .values({
        provider: "kakao",
        providerPlaceId: `e2e-race-${randomUUID()}`,
        name: "동시성 경합 테스트 장소",
        address: "서울시 용산구",
        lat: 37.53,
        lng: 126.97,
      })
      .returning();

    const [racePin] = await db
      .insert(pins)
      .values({
        roomId: roomAId,
        placeId: racePlace?.id ?? "",
        createdBy: memberId,
      })
      .returning();
    const pinId = racePin?.id ?? "";

    // 의도적으로 삭제 요청과 5개의 코멘트 작성 요청을 Promise.all로 동시 발송
    const commentPromises = Array.from({ length: 5 }, (_, i) =>
      api(`/api/v1/pins/${pinId}/comments`, memberAuthUid, {
        method: "POST",
        body: JSON.stringify({ content: `동시 코멘트 ${i}` }),
      }),
    );
    const deletePromise = api(`/api/v1/pins/${pinId}`, memberAuthUid, {
      method: "DELETE",
    });

    const [deleteRes, ...commentResponses] = await Promise.all([
      deletePromise,
      ...commentPromises,
    ]);

    // 삭제는 반드시 성공(200)해야 함
    expect(deleteRes.status).toBe(200);

    // 코멘트 요청은 직렬화 잠금에 의해 201(삭제 전 처리) 또는 404(삭제 후 처리) 중 하나여야 함
    for (const cRes of commentResponses) {
      expect([201, 404]).toContain(cRes.status);
    }

    // 핵심 무결성 검증: 핀이 삭제되었으므로 해당 핀에 속한 '활성 상태(deleted_at is null)'인 코멘트는 반드시 0개!
    const [pinRow] = await db.select().from(pins).where(eq(pins.id, pinId));
    expect(pinRow?.deletedAt).not.toBeNull();

    const activeComments = await db
      .select()
      .from(pinComments)
      .where(and(eq(pinComments.pinId, pinId), isNull(pinComments.deletedAt)));
    expect(activeComments).toHaveLength(0);
  });

  it("방 멤버가 아닌 유저가 핀 삭제 시 403을 반환한다", async () => {
    const response = await api(`/api/v1/pins/${firstPinId}`, outsiderAuthUid, {
      method: "DELETE",
    });
    expect(response.status).toBe(403);
    const body = (await response.json()) as { errorCode: string };
    expect(body.errorCode).toBe("NOT_ROOM_MEMBER");
  });

  it("유효하지 않은 UUID는 400을 반환한다", async () => {
    const response = await api("/api/v1/pins/not-a-uuid", memberAuthUid, {
      method: "DELETE",
    });
    expect(response.status).toBe(400);
  });
});

describe("핀 삭제 권한 (등록자 기준)", () => {
  /** 방장·등록자·일반 멤버를 만든다. 각자 다른 방을 쓸 수 있게 방은 따로 만든다. */
  async function seedCrew() {
    const [owner, registrant, member] = await db
      .insert(users)
      .values([
        { authUid: randomUUID(), nickname: "방장" },
        { authUid: randomUUID(), nickname: "등록자" },
        { authUid: randomUUID(), nickname: "일반멤버" },
      ])
      .returning();
    return { owner, registrant, member };
  }

  async function seedRoom(
    ownerId: string,
    memberIds: string[],
    name = "핀 권한 방",
  ) {
    const [room] = await db
      .insert(rooms)
      .values({ ownerId, type: "shared", name, color: "gray" })
      .returning();
    await db
      .insert(roomMembers)
      .values(memberIds.map((userId) => ({ roomId: room.id, userId })));
    return room.id;
  }

  async function seedPlace() {
    const [place] = await db
      .insert(places)
      .values({
        provider: "kakao",
        providerPlaceId: `e2e-owner-${randomUUID()}`,
        name: "권한 테스트 장소",
        address: "서울시 성동구",
        lat: 37.54,
        lng: 127.05,
      })
      .returning();
    return place.id;
  }

  async function seedPin(roomId: string, createdBy: string | null) {
    const placeId = await seedPlace();
    const [pin] = await db
      .insert(pins)
      .values({ roomId, placeId, createdBy })
      .returning();
    return pin.id;
  }

  async function seedComment(pinId: string, createdBy: string) {
    await db
      .insert(pinComments)
      .values({ pinId, createdBy, content: "권한 테스트 코멘트" });
  }

  const isPinDeleted = async (pinId: string) => {
    const [row] = await db.select().from(pins).where(eq(pins.id, pinId));
    return Boolean(row?.deletedAt);
  };

  const activeCommentCount = (pinId: string) =>
    db.$count(
      pinComments,
      and(eq(pinComments.pinId, pinId), isNull(pinComments.deletedAt)),
    );

  const leaveRoom = (roomId: string, userId: string) =>
    db
      .update(roomMembers)
      .set({ deletedAt: new Date() })
      .where(
        and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, userId)),
      );

  const deletePinAs = (pinId: string, authUid: string) =>
    api(`/api/v1/pins/${pinId}`, authUid, { method: "DELETE" });

  it("등록자가 아닌 멤버와 방장은 403 PIN_DELETE_FORBIDDEN을 받고 핀과 코멘트는 남는다", async () => {
    const { owner, registrant, member } = await seedCrew();
    const roomId = await seedRoom(owner.id, [
      owner.id,
      registrant.id,
      member.id,
    ]);
    const pinId = await seedPin(roomId, registrant.id);
    await seedComment(pinId, registrant.id);

    for (const outsider of [member, owner]) {
      const res = await deletePinAs(pinId, outsider.authUid);
      expect(res.status).toBe(403);
      expect((await res.json()).errorCode).toBe("PIN_DELETE_FORBIDDEN");
    }

    expect(await isPinDeleted(pinId)).toBe(false);
    expect(await activeCommentCount(pinId)).toBe(1);
  });

  it("등록자는 삭제할 수 있고 같은 장소의 다른 방 핀과 그 코멘트는 남는다", async () => {
    const { owner, registrant, member } = await seedCrew();
    const members = [owner.id, registrant.id, member.id];
    const roomX = await seedRoom(owner.id, members, "핀 방 X");
    const roomY = await seedRoom(owner.id, members, "핀 방 Y");
    const placeId = await seedPlace();
    const [pinX, pinY] = await db
      .insert(pins)
      .values(
        [roomX, roomY].map((roomId) => ({
          roomId,
          placeId,
          createdBy: registrant.id,
        })),
      )
      .returning({ id: pins.id });
    await seedComment(pinX.id, registrant.id);
    await seedComment(pinY.id, registrant.id);

    const res = await deletePinAs(pinX.id, registrant.authUid);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { ok: true } });

    expect(await isPinDeleted(pinX.id)).toBe(true);
    expect(await activeCommentCount(pinX.id)).toBe(0);
    expect(await isPinDeleted(pinY.id)).toBe(false);
    expect(await activeCommentCount(pinY.id)).toBe(1);
  });

  it("등록자가 방을 나가면 일반 멤버도 방장이 아니어도 삭제할 수 있다", async () => {
    const { owner, registrant, member } = await seedCrew();
    const roomId = await seedRoom(owner.id, [
      owner.id,
      registrant.id,
      member.id,
    ]);
    const pinId = await seedPin(roomId, registrant.id);
    await seedComment(pinId, registrant.id);
    await leaveRoom(roomId, registrant.id);

    const res = await deletePinAs(pinId, member.authUid);
    expect(res.status).toBe(200);
    expect(await isPinDeleted(pinId)).toBe(true);
    expect(await activeCommentCount(pinId)).toBe(0);
  });

  it("등록자가 탈퇴하면 남은 멤버도 삭제할 수 있다", async () => {
    const { owner, registrant, member } = await seedCrew();
    const roomId = await seedRoom(owner.id, [
      owner.id,
      registrant.id,
      member.id,
    ]);
    const pinId = await seedPin(roomId, registrant.id);

    const pair = await app.get(SessionService).issue(registrant.authUid);
    const withdrawRes = await fetch(`${baseUrl}/api/v1/users/me`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${pair.accessToken}` },
    });
    expect(withdrawRes.status).toBe(200);

    const res = await deletePinAs(pinId, member.authUid);
    expect(res.status).toBe(200);
    expect(await isPinDeleted(pinId)).toBe(true);
  });

  it("등록자가 방에 다시 들어오면 다른 멤버의 삭제 권한은 다시 막힌다", async () => {
    const { owner, registrant, member } = await seedCrew();
    const roomId = await seedRoom(owner.id, [
      owner.id,
      registrant.id,
      member.id,
    ]);
    const pinId = await seedPin(roomId, registrant.id);
    await leaveRoom(roomId, registrant.id);

    // 재가입: 예전 멤버십 행은 soft delete 상태로 두고 새 활성 행을 추가한다
    await db.insert(roomMembers).values({ roomId, userId: registrant.id });
    const res = await deletePinAs(pinId, member.authUid);
    expect(res.status).toBe(403);
    expect((await res.json()).errorCode).toBe("PIN_DELETE_FORBIDDEN");
    expect(await isPinDeleted(pinId)).toBe(false);
  });

  it("목록과 상세의 canDelete는 등록자에게 true, 다른 멤버에게 false이고 등록자가 나가면 다른 멤버에게 true가 된다", async () => {
    const { owner, registrant, member } = await seedCrew();
    const roomId = await seedRoom(owner.id, [
      owner.id,
      registrant.id,
      member.id,
    ]);
    const pinId = await seedPin(roomId, registrant.id);
    // 등록자가 없는 핀(createdBy null)도 canDelete가 null이 아닌 boolean이어야 한다
    const orphanPinId = await seedPin(roomId, null);

    const listCanDelete = async (authUid: string) => {
      const res = await api(`/api/v1/pins?roomId=${roomId}`, authUid);
      const { data } = (await res.json()) as {
        data: Array<{ id: string; canDelete: boolean }>;
      };
      return Object.fromEntries(data.map((p) => [p.id, p.canDelete]));
    };
    const detailCanDelete = async (authUid: string) => {
      const res = await api(`/api/v1/pins/${pinId}`, authUid);
      const { data } = (await res.json()) as {
        data: { canDelete: boolean };
      };
      return data.canDelete;
    };

    let list = await listCanDelete(registrant.authUid);
    expect(list[pinId]).toBe(true);
    expect(list[orphanPinId]).toBe(true);
    list = await listCanDelete(member.authUid);
    expect(list[pinId]).toBe(false);
    expect(list[orphanPinId]).toBe(true);
    expect(await detailCanDelete(registrant.authUid)).toBe(true);
    expect(await detailCanDelete(member.authUid)).toBe(false);

    await leaveRoom(roomId, registrant.id);
    expect((await listCanDelete(member.authUid))[pinId]).toBe(true);
    expect(await detailCanDelete(member.authUid)).toBe(true);
    expect((await deletePinAs(orphanPinId, member.authUid)).status).toBe(200);
  });

  it("저장소 softDelete는 등록자가 아니면 false를 돌려주고 핀과 코멘트를 건드리지 않는다", async () => {
    const { owner, registrant, member } = await seedCrew();
    const roomId = await seedRoom(owner.id, [
      owner.id,
      registrant.id,
      member.id,
    ]);
    const pinId = await seedPin(roomId, registrant.id);
    await seedComment(pinId, registrant.id);

    const repository = app.get(PinRepository);
    expect(await repository.softDelete(pinId, member.id)).toBe(false);

    expect(await isPinDeleted(pinId)).toBe(false);
    expect(await activeCommentCount(pinId)).toBe(1);
  });
});
