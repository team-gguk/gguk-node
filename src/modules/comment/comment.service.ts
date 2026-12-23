import { HttpStatus, Injectable } from "@nestjs/common";
import { AppException } from "../../common/exceptions/app.exception";
import type { RequestUser } from "../../common/guards/current-user.guard";
import { assertRoomAccess, type RoomUser } from "../room/room-access";
import type { CommentListQuery, CreateCommentRequest } from "./comment.dto";
import { CommentRepository } from "./comment.repository";
import type { CommentListResponse, CommentResponse } from "./comment.type";

@Injectable()
export class CommentService {
  constructor(private readonly commentRepository: CommentRepository) {}

  async list(
    user: RequestUser,
    pinId: string,
    query: CommentListQuery,
  ): Promise<CommentListResponse> {
    await this.requireMembership(user, pinId);

    const rows = await this.commentRepository.findActiveComments(
      pinId,
      query.page * query.pageSize,
      query.pageSize + 1,
    );
    const comments = rows
      .slice(0, query.pageSize)
      .reverse()
      .map((row) => ({
        id: row.id,
        content: row.content,
        createdAt: row.createdAt,
        author: {
          id: row.authorId,
          nickname: row.authorNickname,
          avatar: row.authorAvatar,
        },
        canDelete: row.authorId === user.id,
      }));

    return {
      data: comments,
      pagination: {
        page: query.page,
        pageSize: query.pageSize,
        hasNext: rows.length > query.pageSize,
      },
    };
  }

  async create(
    user: RequestUser,
    pinId: string,
    request: CreateCommentRequest,
  ): Promise<CommentResponse> {
    await this.requireMembership(user, pinId);

    const comment = await this.commentRepository.create(
      pinId,
      user.id,
      request.content,
      // 작성 시점 프로필 스냅샷 (QA 스펙 EC-016).
      { nickname: user.nickname, avatar: user.avatar },
    );
    if (!comment) {
      throw new AppException(
        "PIN_NOT_FOUND",
        "핀을 찾을 수 없습니다.",
        HttpStatus.NOT_FOUND,
      );
    }

    return {
      id: comment.id,
      content: comment.content,
      createdAt: comment.createdAt,
      author: {
        id: user.id,
        nickname: user.nickname,
        avatar: user.avatar,
      },
      canDelete: true,
    };
  }

  async delete(
    user: RequestUser,
    pinId: string,
    commentId: string,
  ): Promise<void> {
    await this.requireMembership(user, pinId);

    const comment = await this.commentRepository.findActiveComment(
      pinId,
      commentId,
    );
    if (!comment) {
      throw new AppException(
        "COMMENT_NOT_FOUND",
        "코멘트를 찾을 수 없습니다.",
        HttpStatus.NOT_FOUND,
      );
    }
    if (comment.createdBy !== user.id) {
      throw new AppException(
        "COMMENT_DELETE_FORBIDDEN",
        "작성자만 코멘트를 삭제할 수 있습니다.",
        HttpStatus.FORBIDDEN,
      );
    }

    const deleted = await this.commentRepository.softDelete(
      pinId,
      commentId,
      user.id,
    );
    if (!deleted) {
      throw new AppException(
        "COMMENT_NOT_FOUND",
        "코멘트를 찾을 수 없습니다.",
        HttpStatus.NOT_FOUND,
      );
    }
  }

  private async requireMembership(
    user: RoomUser,
    pinId: string,
  ): Promise<void> {
    const pin = await this.commentRepository.findActivePin(pinId);
    if (!pin) {
      throw new AppException(
        "PIN_NOT_FOUND",
        "핀을 찾을 수 없습니다.",
        HttpStatus.NOT_FOUND,
      );
    }

    const isMember = await this.commentRepository.hasActiveMembership(
      pin.roomId,
      user.id,
    );
    if (!isMember) {
      throw new AppException(
        "NOT_ROOM_MEMBER",
        "방의 멤버가 아닙니다.",
        HttpStatus.FORBIDDEN,
      );
    }
    assertRoomAccess(user, pin.roomType);
  }
}
