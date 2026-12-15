import { HttpStatus, Injectable } from "@nestjs/common";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
} from "drizzle-orm";
import { AppException } from "../../common/exceptions/app.exception";
import type { PinExtractionTask } from "../../common/tasks/pin-extraction-task.dto";
import {
  DatabaseService,
  type DatabaseTransaction,
} from "../../infrastructures/db/database.service";
import { pins } from "../pin/pin.schema";
import { rooms } from "../room/room.schema";
import { lockMemberRooms } from "../room/room.transaction";
import { placeSources } from "../source/place-source.schema";
import { sources } from "../source/source.schema";
import { resolveTaskUserId } from "../user/user.transaction";
import { places } from "./place.schema";
import type { DuplicatedPlace, PlaceMatch } from "./place.type";
import { classifyPlaceCategory } from "./place.util";

export type PlaceSaveResult = {
  readonly task: PinExtractionTask;
  readonly retryableFailures: number;
  readonly persistedPlaces: number;
  readonly duplicatedPlaces: DuplicatedPlace[];
};

/** 추출 성공분만 한 트랜잭션으로 반영하고, 실패 장소는 워커 재시도 판단에 전달한다. */
@Injectable()
export class PlaceResultRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  resolveTask(task: PinExtractionTask) {
    return this.databaseService.db.transaction((tx) =>
      this.resolveTarget(tx, task),
    );
  }

  /** 추출 중에도 이관·탈퇴가 가능하다. 저장 시에는 같은 트랜잭션에서 대상과 멤버십을 다시 확인한다. */
  private async resolveTarget(
    tx: DatabaseTransaction,
    task: PinExtractionTask,
  ): Promise<PinExtractionTask | undefined> {
    const [source] = await tx
      .select({ id: sources.id })
      .from(sources)
      .where(
        and(
          eq(sources.id, task.sourceId),
          eq(sources.type, "instagram"),
          isNull(sources.deletedAt),
        ),
      );
    if (!source) return;
    const createdBy = await resolveTaskUserId(tx, task.createdBy);
    if (!createdBy) return;
    const targets =
      createdBy === task.createdBy
        ? task.roomIds
        : await this.remapPersonalRoom(tx, task, createdBy);
    const roomIds = await lockMemberRooms(tx, createdBy, targets);
    if (roomIds.length === 0) return;
    return { ...task, createdBy, roomIds };
  }

  /** 이관으로 닫힌 게스트 개인방만 바꾼다. 공동방은 기존 ID로 현재 멤버십을 확인한다. */
  private async remapPersonalRoom(
    tx: DatabaseTransaction,
    task: PinExtractionTask,
    memberId: string,
  ) {
    const [previous] = await tx
      .select({ id: rooms.id })
      .from(rooms)
      .where(
        and(
          eq(rooms.ownerId, task.createdBy),
          eq(rooms.type, "personal"),
          isNotNull(rooms.deletedAt),
          inArray(rooms.id, task.roomIds),
        ),
      );
    if (!previous) return task.roomIds;
    const [current] = await tx
      .select({ id: rooms.id })
      .from(rooms)
      .where(
        and(
          eq(rooms.ownerId, memberId),
          eq(rooms.type, "personal"),
          isNull(rooms.deletedAt),
        ),
      );
    if (!current) return task.roomIds;
    return task.roomIds.map((id) => (id === previous.id ? current.id : id));
  }

  async save(
    request: PinExtractionTask,
    matches: PlaceMatch[],
  ): Promise<PlaceSaveResult | undefined> {
    // retryable을 명시한 AppException은 그 값을 그대로 따르고, 명시하지 않았으면
    // 5xx만 재시도 가능으로 본다(AppException 기본 규칙과 동일). geocoder가 모든
    // 실패를 502로 뭉뚱그려도 retryable: false를 명시한 영구 실패(파싱 오류 등)는
    // 여기서 재시도 대상으로 잘못 집계되지 않는다.
    const retryableFailures = matches.filter((match) => {
      if (match.geocoding.status !== "rejected") return false;
      const reason = match.geocoding.reason;
      return (
        reason instanceof AppException &&
        (reason.retryable ?? reason.getStatus() >= 500)
      );
    }).length;
    // 핀에 넣을 이미지는 장소별로 다르므로 후보와 짝지어 들고 간다.
    const successfulMatches = matches.flatMap((match) => {
      if (match.geocoding.status !== "fulfilled") return [];
      const candidate = match.matches[0];
      return candidate ? [{ candidate, images: match.images }] : [];
    });
    // 한 게시물에서 뽑은 서로 다른 추출 결과가 같은 실제 장소로 지오코딩되면
    // provider+providerPlaceId가 겹친다. 그대로 배치 upsert에 넘기면 한 INSERT문
    // 안에서 같은 충돌 대상을 두 번 건드리게 되어 Postgres가 통째로 던진다
    // ("ON CONFLICT DO UPDATE command cannot affect row a second time") —
    // Map이 같은 키를 덮어써 장소당 한 건만 남긴다. 이때 이미지도 남은 쪽
    // 것만 유지한다(겹친 추출이 사진을 나눠 가진 드문 케이스는 합치지 않는다).
    const uniquePlaces = [
      ...new Map(
        successfulMatches.map((match) => [
          `${match.candidate.provider}:${match.candidate.providerPlaceId}`,
          match,
        ]),
      ).values(),
    ];

    return this.databaseService.db.transaction(async (tx) => {
      const task = await this.resolveTarget(tx, request);
      if (!task) return;
      if (uniquePlaces.length === 0) {
        return {
          task,
          retryableFailures,
          persistedPlaces: 0,
          duplicatedPlaces: [],
        };
      }
      // Batch insert places (N+1 방지)
      const insertedPlaces = await tx
        .insert(places)
        .values(
          uniquePlaces.map(({ candidate }) => ({
            provider: candidate.provider,
            providerPlaceId: candidate.providerPlaceId,
            name: candidate.placeName,
            address: candidate.address,
            lat: candidate.coordinate.lat,
            lng: candidate.coordinate.lng,
            phone: candidate.phone,
            category: candidate.category,
            categoryGroup: classifyPlaceCategory(candidate.category),
            externalUrl: candidate.mapUrl,
          })),
        )
        .onConflictDoUpdate({
          target: [places.provider, places.providerPlaceId],
          targetWhere: isNull(places.deletedAt),
          set: {
            name: sql`excluded.name`,
            address: sql`excluded.address`,
            lat: sql`excluded.lat`,
            lng: sql`excluded.lng`,
            phone: sql`excluded.phone`,
            category: sql`excluded.category`,
            categoryGroup: sql`excluded.category_group`,
            externalUrl: sql`excluded.external_url`,
            updatedAt: sql`now()`,
          },
        })
        .returning({
          id: places.id,
          provider: places.provider,
          providerPlaceId: places.providerPlaceId,
        });

      // upsert 반환 순서에 기대지 않고 장소 키로 이미지를 맞춘다.
      const imagesByPlaceKey = new Map(
        uniquePlaces.map(({ candidate, images }) => [
          `${candidate.provider}:${candidate.providerPlaceId}`,
          images,
        ]),
      );

      if (insertedPlaces.length !== uniquePlaces.length) {
        throw new AppException(
          "PLACE_UPSERT_FAILED",
          "장소를 저장하지 못했습니다.",
          HttpStatus.BAD_GATEWAY,
        );
      }

      // Batch insert placeSources
      await tx
        .insert(placeSources)
        .values(
          insertedPlaces.map((place) => ({
            placeId: place.id,
            sourceId: task.sourceId,
          })),
        )
        .onConflictDoNothing({
          target: [placeSources.placeId, placeSources.sourceId],
          where: isNull(placeSources.deletedAt),
        });

      // 핀을 넣기 전에 읽어야 한다. insert 후엔 재배달분과 구분되지 않는다.
      const duplicatedPlaces = await this.findDuplicated(
        tx,
        task,
        insertedPlaces,
      );

      // Batch insert pins
      await tx
        .insert(pins)
        .values(
          task.roomIds.flatMap((roomId) =>
            insertedPlaces.map((place) => {
              const placeImages = imagesByPlaceKey.get(
                `${place.provider}:${place.providerPlaceId}`,
              );
              return {
                roomId,
                placeId: place.id,
                sourceId: task.sourceId,
                createdBy: task.createdBy,
                // 게시물 이미지는 핀(게시물×방)의 것이다. 같은 장소를 다른 글로
                // 저장한 사람의 사진이 이 핀의 썸네일을 덮지 않는다.
                images: placeImages?.length ? placeImages : null,
              };
            }),
          ),
        )
        .onConflictDoUpdate({
          target: [pins.roomId, pins.placeId],
          targetWhere: isNull(pins.deletedAt),
          set: {
            // 재배달·재저장 멱등 처리. 이미 있는 사진은 지키고(남의 게시물
            // 사진이 내 핀을 못 덮는다), 이미지 수집 실패로 비어 있던 핀만
            // 다시 저장될 때 채운다.
            images: sql`coalesce(${pins.images}, excluded.images)`,
          },
        });
      return {
        task,
        retryableFailures,
        persistedPlaces: uniquePlaces.length,
        duplicatedPlaces,
      };
    });
  }

  private async findDuplicated(
    tx: DatabaseTransaction,
    task: PinExtractionTask,
    insertedPlaces: { id: string }[],
  ): Promise<DuplicatedPlace[]> {
    if (!task.enqueuedAt) return [];

    // 방 여러 곳이 한꺼번에 중복이어도 장소당 한 건이다(FR-021). 같은 저장은
    // created_at이 같아 id까지 봐야 매번 같은 핀이 뽑힌다.
    return tx
      .selectDistinctOn([pins.placeId], {
        pinId: pins.id,
        placeId: pins.placeId,
        placeName: places.name,
        thumbnailUrl: sql<string | null>`${pins.images} ->> 0`,
      })
      .from(pins)
      .innerJoin(places, eq(pins.placeId, places.id))
      .where(
        and(
          inArray(pins.roomId, task.roomIds),
          inArray(
            pins.placeId,
            insertedPlaces.map((place) => place.id),
          ),
          isNull(pins.deletedAt),
          lt(pins.createdAt, new Date(task.enqueuedAt)),
        ),
      )
      .orderBy(pins.placeId, desc(pins.createdAt), desc(pins.id));
  }
}
