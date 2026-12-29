import {
  Injectable,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { subject } from '@casl/ability';
import { PrismaService } from '@/core/database/prisma.service';
import { CaslAbilityFactory } from '@/core/security/casl-ability.factory';
import { ErrorCode } from '@/core/common/enums';
import {
  CreatePostDto,
  UpdatePostDto,
  PostQueryDto,
} from './dto';
import { resolveDirectImageUrl } from '@/core/utils/image-resolver.util';

const POST_AUTHOR_SELECT = {
  id: true,
  username: true,
  name: true,
  first_name: true,
  last_name: true,
  profile_picture_url: true,
};

const POST_COMMUNITY_SELECT = {
  id: true,
  name: true,
  slug: true,
  is_private: true,
  creator_id: true,
  profile_picture_url: true,
  banner_url: true,
  deleted_at: true,
  category: {
    select: {
      id: true,
      name: true,
    },
  },
};

const POST_EVENT_SELECT = {
  id: true,
  title: true,
  starts_at: true,
  ends_at: true,
  cover_image_url: true,
  visibility: true,
  approval_status: true,
  creator_id: true,
  community_id: true,
  deleted_at: true,
  community: {
    select: POST_COMMUNITY_SELECT,
  },
};

@Injectable()
export class PostsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly caslAbilityFactory: CaslAbilityFactory,
  ) {}

  /**
   * Resolve tags & optional image URL for post creation
   */
  private async resolveTagsAndMedia(dto: CreatePostDto) {
    const tagRecords: { id: string; name: string }[] = [];
    if (dto.tags && dto.tags.length > 0) {
      for (const rawTag of dto.tags) {
        const name = rawTag.trim().toLowerCase();
        if (name) {
          const tag = await this.prisma.tags.upsert({
            where: { name },
            create: { name },
            update: {},
          });
          tagRecords.push(tag);
        }
      }
    }

    const resolvedMediaUrl =
      dto.mediaUrl && dto.mediaUrl.trim()
        ? dto.mediaUrl.trim().startsWith('data:image/')
          ? dto.mediaUrl.trim()
          : await resolveDirectImageUrl(dto.mediaUrl.trim())
        : null;

    return { tagRecords, resolvedMediaUrl };
  }

  /**
   * Shared membership lookup for a community
   */
  private async getCommunityMembership(communityId: string, creatorId: string, userId?: string) {
    if (!userId) {
      return { isOwner: false, isLeader: false, isMember: false };
    }
    if (creatorId === userId) {
      return { isOwner: true, isLeader: true, isMember: true };
    }
    const membership = await this.prisma.community_members.findUnique({
      where: {
        community_id_user_id: {
          community_id: communityId,
          user_id: userId,
        },
      },
    });
    const isLeader = membership?.role === 'admin' || membership?.role === 'moderator';
    return {
      isOwner: false,
      isLeader,
      isMember: Boolean(membership),
    };
  }

  /**
   * Validate event existence, visibility, approval, bans, and optional participant/organizer write permission
   */
  private async assertEventAccess(
    event: any,
    userId?: string,
    requireParticipantOrLeader = false,
  ) {
    if (!event || event.deleted_at !== null || !event.community || event.community.deleted_at !== null) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Event not found',
      });
    }

    const role = await this.getCommunityMembership(
      event.community.id,
      event.community.creator_id,
      userId,
    );
    const isCreator = Boolean(userId && event.creator_id === userId);
    const isOrganizer = role.isLeader || isCreator;

    if (event.community.is_private && !role.isMember) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: userId
          ? 'This community is private. Membership required to access event posts.'
          : 'This community is private. Authentication required.',
      });
    }

    if (event.visibility === 'community' && !role.isMember) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'This event is restricted to community members.',
      });
    }

    if (event.approval_status && event.approval_status !== 'approved' && !isOrganizer) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Event not found',
      });
    }

    if (userId && typeof this.prisma.event_bans?.findUnique === 'function') {
      const ban = await this.prisma.event_bans.findUnique({
        where: {
          event_id_user_id: {
            event_id: event.id,
            user_id: userId,
          },
        },
      });
      if (ban) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: 'You are banned from this event',
        });
      }
    }

    if (requireParticipantOrLeader) {
      if (!userId) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: 'Authentication required',
        });
      }

      if (!isOrganizer) {
        const participant =
          typeof this.prisma.event_participants?.findUnique === 'function'
            ? await this.prisma.event_participants.findUnique({
                where: {
                  event_id_user_id: {
                    event_id: event.id,
                    user_id: userId,
                  },
                },
              })
            : null;

        if (!participant) {
          throw new ForbiddenException({
            code: ErrorCode.FORBIDDEN,
            message: 'Only event participants and organizers can create posts in this event',
          });
        }
      }
    }
  }

  /**
   * Shared parent access assertion for single-post operations (findOne, toggleReaction, toggleSave)
   */
  private async assertPostParentAccess(post: any, userId?: string) {
    if (!post || (post.author && post.author.deleted_at !== null)) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Post not found',
      });
    }

    if (post.event) {
      await this.assertEventAccess(post.event, userId, false);
      return;
    }

    if (!post.community || post.community.deleted_at !== null) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Post not found',
      });
    }

    if (post.community.is_private) {
      if (!userId) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: 'This community is private. Authentication required.',
        });
      }

      const role = await this.getCommunityMembership(
        post.community.id,
        post.community.creator_id,
        userId,
      );
      if (!role.isMember) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: 'This community is private. Membership required to view post.',
        });
      }
    }
  }

  private async getBlockedUserIds(userId?: string): Promise<string[]> {
    if (!userId) return [];
    const [blocksGiven, blocksReceived] = await Promise.all([
      this.prisma.user_blocks.findMany({
        where: { blocker_id: userId },
        select: { blocked_id: true },
      }),
      this.prisma.user_blocks.findMany({
        where: { blocked_id: userId },
        select: { blocker_id: true },
      }),
    ]);

    return [
      ...blocksGiven.map((b) => b.blocked_id),
      ...blocksReceived.map((b) => b.blocker_id),
    ];
  }

  private formatEventSummary(event: any) {
    if (!event) return null;
    return {
      id: event.id,
      title: event.title,
      startsAt: event.starts_at,
      endsAt: event.ends_at,
      coverImageUrl: event.cover_image_url,
      visibility: event.visibility,
      communityId: event.community_id,
      community: event.community
        ? {
            id: event.community.id,
            name: event.community.name,
            slug: event.community.slug,
            category: event.community.category,
            profile_picture_url: event.community.profile_picture_url,
            banner_url: event.community.banner_url,
          }
        : null,
    };
  }

  private formatCommunitySummary(community: any) {
    if (!community) return null;
    return {
      id: community.id,
      name: community.name,
      slug: community.slug,
      category: community.category,
      profile_picture_url: community.profile_picture_url,
      banner_url: community.banner_url,
    };
  }

  private formatPostItem(p: any, userId?: string) {
    const isEdited = Boolean(
      p.updated_at &&
        p.created_at &&
        new Date(p.updated_at).getTime() - new Date(p.created_at).getTime() > 2000,
    );

    const communitySummary = p.community ? this.formatCommunitySummary(p.community) : null;
    const eventSummary = p.event ? this.formatEventSummary(p.event) : null;

    return {
      id: p.id,
      communityId: p.community_id ?? null,
      eventId: p.event_id ?? null,
      ...(communitySummary ? { community: communitySummary } : {}),
      ...(eventSummary ? { event: eventSummary } : {}),
      title: p.title,
      content: p.content,
      mediaUrl: p.media_url,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
      isEdited,
      is_edited: isEdited,
      author: p.author,
      tags: Array.isArray(p.tags) ? p.tags.map((t: any) => t.tag.name) : [],
      reactionCount: p._count?.reactions ?? 0,
      hasReacted: userId ? Boolean(p.reactions?.length > 0) : false,
      hasSaved: userId ? Boolean(p.saved_by?.length > 0) : false,
      commentCount: p._count?.comments ?? 0,
    };
  }

  /**
   * Create a new post in a community (Member+ only)
   */
  async create(communitySlug: string, userId: string, dto: CreatePostDto) {
    const community = await this.prisma.communities.findFirst({
      where: { slug: communitySlug, deleted_at: null },
    });

    if (!community) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Community not found',
      });
    }

    const role = await this.getCommunityMembership(community.id, community.creator_id, userId);
    if (!role.isMember) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Only community members can create posts',
      });
    }

    const { tagRecords, resolvedMediaUrl } = await this.resolveTagsAndMedia(dto);

    const post = await this.prisma.posts.create({
      data: {
        community_id: community.id,
        event_id: null,
        author_id: userId,
        title: dto.title ?? null,
        content: dto.content ?? null,
        media_url: resolvedMediaUrl,
        tags:
          tagRecords.length > 0
            ? {
                create: tagRecords.map((t) => ({ tag_id: t.id })),
              }
            : undefined,
      },
      include: {
        author: { select: POST_AUTHOR_SELECT },
        tags: { include: { tag: true } },
      },
    });

    return {
      id: post.id,
      communityId: post.community_id,
      eventId: (post as any).event_id ?? null,
      title: post.title,
      content: post.content,
      mediaUrl: post.media_url,
      createdAt: post.created_at,
      updatedAt: post.updated_at,
      author: post.author,
      tags: post.tags.map((t) => t.tag.name),
      reactionCount: 0,
      hasReacted: false,
      hasSaved: false,
      commentCount: 0,
    };
  }

  /**
   * Create a new post belonging to an event (Joined participants & organizers)
   */
  async createForEvent(eventId: string, userId: string, dto: CreatePostDto) {
    const event = await this.prisma.events.findFirst({
      where: { id: eventId, deleted_at: null },
      select: POST_EVENT_SELECT,
    });

    await this.assertEventAccess(event, userId, true);

    const { tagRecords, resolvedMediaUrl } = await this.resolveTagsAndMedia(dto);

    const post = await this.prisma.posts.create({
      data: {
        community_id: null,
        event_id: event!.id,
        author_id: userId,
        title: dto.title ?? null,
        content: dto.content ?? null,
        media_url: resolvedMediaUrl,
        tags:
          tagRecords.length > 0
            ? {
                create: tagRecords.map((t) => ({ tag_id: t.id })),
              }
            : undefined,
      },
      include: {
        author: { select: POST_AUTHOR_SELECT },
        event: { select: POST_EVENT_SELECT },
        tags: { include: { tag: true } },
      },
    });

    return this.formatPostItem(post, userId);
  }

  /**
   * List posts in a community (supports scope: community [default] | event | all, and optional eventId filter)
   */
  async findAll(communitySlug: string, query: PostQueryDto, userId?: string) {
    const community = await this.prisma.communities.findFirst({
      where: { slug: communitySlug, deleted_at: null },
    });

    if (!community) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Community not found',
      });
    }

    let role = { isOwner: false, isLeader: false, isMember: false };
    const scope = query.eventId ? 'event' : (query.scope || 'community');

    // Privacy gate: private communities require authentication & membership
    if (community.is_private) {
      if (!userId) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: 'This community is private. Authentication required.',
        });
      }

      role = await this.getCommunityMembership(community.id, community.creator_id, userId);
      if (!role.isMember) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: 'This community is private. Membership required to view posts.',
        });
      }
    } else if (userId && scope !== 'community') {
      role = await this.getCommunityMembership(community.id, community.creator_id, userId);
    }

    const blockedUserIds = await this.getBlockedUserIds(userId);

    const page = query.page || 1;
    const limit = query.limit || 20;
    const skip = (page - 1) * limit;

    const where: any = {
      deleted_at: null,
      author: {
        deleted_at: null,
      },
    };

    if (scope === 'community') {
      where.community_id = community.id;
    } else {
      let bannedEventIds: string[] = [];
      if (userId && typeof this.prisma.event_bans?.findMany === 'function') {
        const bans = await this.prisma.event_bans.findMany({
          where: { user_id: userId },
          select: { event_id: true },
        });
        bannedEventIds = bans.map((b) => b.event_id);
      }

      const eventScopeFilter: any = {
        community_id: community.id,
        deleted_at: null,
      };
      if (bannedEventIds.length > 0) {
        eventScopeFilter.id = { notIn: bannedEventIds };
      }
      if (!role.isLeader) {
        eventScopeFilter.AND = [
          {
            OR: [
              { approval_status: 'approved' },
              ...(userId ? [{ creator_id: userId }] : []),
            ],
          },
          ...(role.isMember ? [] : [{ visibility: 'public' }]),
        ];
      }

      if (query.eventId) {
        where.event_id = query.eventId;
        where.event = eventScopeFilter;
      } else if (scope === 'event') {
        where.event_id = { not: null };
        where.event = eventScopeFilter;
      } else {
        // scope === 'all'
        where.AND = [
          {
            OR: [
              { community_id: community.id },
              { event: eventScopeFilter },
            ],
          },
        ];
      }
    }

    if (blockedUserIds.length > 0) {
      where.author_id = { notIn: blockedUserIds };
    }

    if (query.tag) {
      where.tags = {
        some: {
          tag: {
            name: query.tag.trim().toLowerCase(),
          },
        },
      };
    }

    if (query.q) {
      const searchCondition = {
        OR: [
          { title: { contains: query.q, mode: 'insensitive' } },
          { content: { contains: query.q, mode: 'insensitive' } },
        ],
      };
      if (Array.isArray(where.AND)) {
        where.AND.push(searchCondition);
      } else {
        where.OR = searchCondition.OR;
      }
    }

    const orderBy: any = {};
    if (query.sort === 'popular') {
      orderBy.reactions = { _count: query.order || 'desc' };
    } else {
      orderBy.created_at = query.order || 'desc';
    }

    const includeObj: any = {
      author: { select: POST_AUTHOR_SELECT },
      tags: { include: { tag: true } },
      _count: {
        select: {
          reactions: true,
          comments: { where: { deleted_at: null } },
        },
      },
      ...(userId
        ? {
            reactions: { where: { user_id: userId } },
            saved_by: { where: { user_id: userId } },
          }
        : {}),
    };

    if (scope !== 'community') {
      includeObj.community = { select: POST_COMMUNITY_SELECT };
      includeObj.event = { select: POST_EVENT_SELECT };
    }

    const [total, items] = await Promise.all([
      this.prisma.posts.count({ where }),
      this.prisma.posts.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: includeObj,
      }),
    ]);

    return {
      data: items.map((p: any) => this.formatPostItem(p, userId)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * List posts belonging to a specific event
   */
  async findAllByEvent(eventId: string, query: PostQueryDto, userId?: string) {
    const event = await this.prisma.events.findFirst({
      where: { id: eventId, deleted_at: null },
      select: POST_EVENT_SELECT,
    });

    await this.assertEventAccess(event, userId, false);

    const blockedUserIds = await this.getBlockedUserIds(userId);
    const page = query.page || 1;
    const limit = query.limit || 20;
    const skip = (page - 1) * limit;

    const where: any = {
      event_id: eventId,
      deleted_at: null,
      author: { deleted_at: null },
    };

    if (blockedUserIds.length > 0) {
      where.author_id = { notIn: blockedUserIds };
    }

    if (query.tag) {
      where.tags = {
        some: {
          tag: {
            name: query.tag.trim().toLowerCase(),
          },
        },
      };
    }

    if (query.q) {
      where.OR = [
        { title: { contains: query.q, mode: 'insensitive' } },
        { content: { contains: query.q, mode: 'insensitive' } },
      ];
    }

    const orderBy: any = {};
    if (query.sort === 'popular') {
      orderBy.reactions = { _count: query.order || 'desc' };
    } else {
      orderBy.created_at = query.order || 'desc';
    }

    const [total, items] = await Promise.all([
      this.prisma.posts.count({ where }),
      this.prisma.posts.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: {
          author: { select: POST_AUTHOR_SELECT },
          event: { select: POST_EVENT_SELECT },
          tags: { include: { tag: true } },
          _count: {
            select: {
              reactions: true,
              comments: { where: { deleted_at: null } },
            },
          },
          ...(userId
            ? {
                reactions: { where: { user_id: userId } },
                saved_by: { where: { user_id: userId } },
              }
            : {}),
        },
      }),
    ]);

    return {
      data: items.map((p: any) => this.formatPostItem(p, userId)),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get single post by ID (supports community posts and event posts)
   */
  async findOne(id: string, userId?: string) {
    const post: any = await this.prisma.posts.findFirst({
      where: { id, deleted_at: null },
      include: {
        community: {
          select: POST_COMMUNITY_SELECT,
        },
        event: {
          select: POST_EVENT_SELECT,
        },
        author: {
          select: {
            ...POST_AUTHOR_SELECT,
            deleted_at: true,
          },
        },
        tags: {
          include: {
            tag: true,
          },
        },
        _count: {
          select: {
            reactions: true,
            comments: { where: { deleted_at: null } },
          },
        },
        ...(userId
          ? {
              reactions: { where: { user_id: userId } },
              saved_by: { where: { user_id: userId } },
            }
          : {}),
        comments: {
          where: { deleted_at: null, parent_comment_id: null },
          take: 10,
          orderBy: { created_at: 'asc' },
          include: {
            author: {
              select: {
                id: true,
                username: true,
                name: true,
                profile_picture_url: true,
              },
            },
            _count: {
              select: { replies: { where: { deleted_at: null } } },
            },
          },
        },
      },
    });

    await this.assertPostParentAccess(post, userId);

    // Block check
    if (userId) {
      const blockExists = await this.prisma.user_blocks.findFirst({
        where: {
          OR: [
            { blocker_id: userId, blocked_id: post.author_id },
            { blocker_id: post.author_id, blocked_id: userId },
          ],
        },
      });

      if (blockExists) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: 'Post not found',
        });
      }
    }

    const base = this.formatPostItem(post, userId);

    return {
      ...base,
      author: {
        id: post.author.id,
        username: post.author.username,
        name: post.author.name,
        first_name: post.author.first_name,
        last_name: post.author.last_name,
        profile_picture_url: post.author.profile_picture_url,
      },
      comments: post.comments.map((c: any) => ({
        id: c.id,
        content: c.content,
        createdAt: c.created_at,
        updatedAt: c.updated_at,
        author: c.author,
        replyCount: c._count.replies,
      })),
    };
  }

  /**
   * Update post (Author only)
   */
  async update(id: string, userId: string, dto: UpdatePostDto) {
    const post = await this.prisma.posts.findFirst({
      where: { id, deleted_at: null },
    });

    if (!post) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Post not found',
      });
    }

    if (post.author_id !== userId) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Only the author can update this post',
      });
    }

    const updateData: any = {};
    if (dto.title !== undefined) updateData.title = dto.title;
    if (dto.content !== undefined) updateData.content = dto.content;
    if (dto.mediaUrl !== undefined) {
      updateData.media_url =
        dto.mediaUrl && dto.mediaUrl.trim()
          ? dto.mediaUrl.trim().startsWith('data:image/')
            ? dto.mediaUrl.trim()
            : await resolveDirectImageUrl(dto.mediaUrl.trim())
          : null;
    }

    if (dto.tags !== undefined) {
      await this.prisma.post_tags.deleteMany({
        where: { post_id: id },
      });

      if (dto.tags.length > 0) {
        const tagRecords: { id: string; name: string }[] = [];
        for (const rawTag of dto.tags) {
          const name = rawTag.trim().toLowerCase();
          if (name) {
            const tag = await this.prisma.tags.upsert({
              where: { name },
              create: { name },
              update: {},
            });
            tagRecords.push(tag);
          }
        }
        updateData.tags = {
          create: tagRecords.map((t) => ({ tag_id: t.id })),
        };
      }
    }

    const updated: any = await this.prisma.posts.update({
      where: { id },
      data: updateData,
      include: {
        author: { select: POST_AUTHOR_SELECT },
        tags: { include: { tag: true } },
      },
    });

    return {
      id: updated.id,
      communityId: updated.community_id ?? null,
      eventId: updated.event_id ?? null,
      title: updated.title,
      content: updated.content,
      mediaUrl: updated.media_url,
      createdAt: updated.created_at,
      updatedAt: updated.updated_at,
      isEdited: true,
      is_edited: true,
      author: updated.author,
      tags: updated.tags.map((t: any) => t.tag.name),
    };
  }

  /**
   * Soft delete post (Author OR Community Admin/Mod/Owner via CASL OR Event Creator)
   */
  async softDelete(id: string, userId: string): Promise<{ success: true }> {
    const post: any = await this.prisma.posts.findFirst({
      where: { id, deleted_at: null },
      include: {
        event: {
          select: {
            creator_id: true,
            community_id: true,
          },
        },
      },
    });

    if (!post) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Post not found',
      });
    }

    const isEventCreator = Boolean(post.event && post.event.creator_id === userId);
    if (!isEventCreator) {
      const userCommunityRoles = await this.caslAbilityFactory.getUserCommunityRoles(userId);
      const ability = this.caslAbilityFactory.createForUser({ id: userId }, userCommunityRoles);

      const postSubject = subject('Post', {
        author_id: post.author_id,
        community_id: post.community_id ?? post.event?.community_id,
      } as any);

      if (!ability.can('delete', postSubject)) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: 'You do not have permission to delete this post',
        });
      }
    }

    await this.prisma.posts.update({
      where: { id },
      data: { deleted_at: new Date() },
    });

    return { success: true };
  }

  /**
   * Toggle reaction (like) on post
   */
  async toggleReaction(id: string, userId: string) {
    const post = await this.prisma.posts.findFirst({
      where: { id, deleted_at: null },
      include: {
        community: true,
        event: {
          select: POST_EVENT_SELECT,
        },
      },
    });

    await this.assertPostParentAccess(post, userId);

    const existing = await this.prisma.post_reactions.findUnique({
      where: {
        post_id_user_id: {
          post_id: id,
          user_id: userId,
        },
      },
    });

    if (existing) {
      await this.prisma.post_reactions.delete({
        where: {
          post_id_user_id: {
            post_id: id,
            user_id: userId,
          },
        },
      });
    } else {
      await this.prisma.post_reactions.create({
        data: {
          post_id: id,
          user_id: userId,
        },
      });

      if (
        post!.author_id &&
        post!.author_id !== userId &&
        typeof this.prisma.users?.findUnique === 'function'
      ) {
        const reactor = await this.prisma.users.findUnique({
          where: { id: userId },
          select: { name: true, first_name: true, username: true },
        });
        const reactorName = reactor?.first_name || reactor?.name || reactor?.username || 'Someone';
        await this.prisma.notifications.create({
          data: {
            user_id: post!.author_id,
            type: 'post_reaction',
            title: 'New Like on your post',
            message: `${reactorName} liked your post "${post!.title || 'Untitled'}"`,
            related_entity_type: 'post',
            related_entity_id: post!.id,
          },
        }).catch(() => null);
      }
    }

    const reactionCount = await this.prisma.post_reactions.count({
      where: { post_id: id },
    });

    return {
      reacted: !existing,
      reactionCount,
    };
  }

  /**
   * Toggle save (bookmark) on post
   */
  async toggleSave(id: string, userId: string) {
    const post = await this.prisma.posts.findFirst({
      where: { id, deleted_at: null },
      include: {
        community: true,
        event: {
          select: POST_EVENT_SELECT,
        },
      },
    });

    await this.assertPostParentAccess(post, userId);

    const existing = await this.prisma.saved_posts.findUnique({
      where: {
        user_id_post_id: {
          user_id: userId,
          post_id: id,
        },
      },
    });

    if (existing) {
      await this.prisma.saved_posts.delete({
        where: {
          user_id_post_id: {
            user_id: userId,
            post_id: id,
          },
        },
      });
      return { saved: false };
    } else {
      await this.prisma.saved_posts.create({
        data: {
          user_id: userId,
          post_id: id,
        },
      });
      return { saved: true };
    }
  }
}
