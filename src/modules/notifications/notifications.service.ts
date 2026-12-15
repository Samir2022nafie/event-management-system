import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '@/core/database/prisma.service';
import { NotificationQueryDto, RegisterDeviceDto, UnregisterDeviceDto } from './dto';
import { ErrorCode } from '@/core/common/enums';

export interface DispatchNotificationInput {
  userId: string;
  type: string;
  title: string;
  message: string;
  relatedEntityType?: string | null;
  relatedEntityId?: string | null;
  data?: Record<string, any>;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private lastClearedTimestamps = new Map<string, number>();
  private userPreferencesMap = new Map<string, { global: any; specific: Record<string, any> }>();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  async registerDevice(userId: string, dto: RegisterDeviceDto) {
    const token = dto.token.trim();
    const platform = dto.platform || 'android';

    // Reassign device token cleanly if a different user previously signed in on this device
    await this.prisma.user_devices
      .deleteMany({
        where: {
          device_token: token,
          user_id: { not: userId },
        },
      })
      .catch(() => null);

    const device = await this.prisma.user_devices.upsert({
      where: {
        user_id_device_token: {
          user_id: userId,
          device_token: token,
        },
      },
      create: {
        user_id: userId,
        device_token: token,
        platform,
      },
      update: {
        platform,
        updated_at: new Date(),
      },
    });

    return {
      registered: true,
      id: device.id,
      platform: device.platform,
    };
  }

  async unregisterDevice(userId: string, dto: UnregisterDeviceDto) {
    await this.prisma.user_devices.deleteMany({
      where: {
        user_id: userId,
        device_token: dto.token.trim(),
      },
    });
    return { unregistered: true };
  }

  /**
   * Persist a notification in PostgreSQL and send it via Expo Push API to registered user devices.
   */
  async createAndDispatchNotification(input: DispatchNotificationInput) {
    const created = await this.prisma.notifications.create({
      data: {
        user_id: input.userId,
        type: input.type as any,
        title: input.title,
        message: input.message,
        related_entity_type: input.relatedEntityType ?? null,
        related_entity_id: input.relatedEntityId ?? null,
      },
    });

    await this.sendExpoPush([input.userId], {
      title: input.title,
      body: input.message,
      data: {
        notificationId: created.id,
        type: input.type,
        entityType: input.relatedEntityType ?? undefined,
        entityId: input.relatedEntityId ?? undefined,
        ...(input.data || {}),
      },
    }).catch((err) => {
      this.logger.warn(`Non-blocking push delivery failed: ${err?.message || err}`);
    });

    return created;
  }

  /**
   * Deliver push notifications via Expo Push API (free, zero credit card required)
   */
  async sendExpoPush(
    userIds: string[],
    payload: { title: string; body: string; data?: Record<string, any> },
  ) {
    if (!userIds.length || typeof this.prisma.user_devices?.findMany !== 'function') {
      return { sent: 0 };
    }

    const devices = await this.prisma.user_devices.findMany({
      where: { user_id: { in: userIds } },
      select: { device_token: true },
    });

    const tokens = Array.from(
      new Set(
        devices
          .map((d) => d.device_token)
          .filter(
            (t) =>
              typeof t === 'string' &&
              (t.startsWith('ExponentPushToken[') || t.startsWith('ExpoPushToken[')),
          ),
      ),
    );

    if (tokens.length === 0) {
      return { sent: 0 };
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Accept-encoding': 'gzip, deflate',
      'Content-Type': 'application/json',
    };
    const expoAccessToken = this.configService?.get<string>('expo.accessToken');
    if (expoAccessToken) {
      headers.Authorization = `Bearer ${expoAccessToken}`;
    }

    let sent = 0;
    for (let i = 0; i < tokens.length; i += 100) {
      const chunk = tokens.slice(i, i + 100);
      const messages = chunk.map((to) => ({
        to,
        sound: 'default',
        title: payload.title,
        body: payload.body,
        data: payload.data || {},
        channelId: 'default',
      }));

      try {
        const res = await fetch('https://exp.host/--/api/v2/push/send', {
          method: 'POST',
          headers,
          body: JSON.stringify(messages),
        });
        const json: any = await res.json().catch(() => null);
        const tickets: any[] = Array.isArray(json?.data) ? json.data : [];

        const invalidTokens: string[] = [];
        tickets.forEach((ticket, idx) => {
          if (ticket?.status === 'ok') {
            sent += 1;
          } else if (ticket?.details?.error === 'DeviceNotRegistered' && chunk[idx]) {
            invalidTokens.push(chunk[idx]);
          }
        });

        if (invalidTokens.length > 0) {
          await this.prisma.user_devices
            .deleteMany({
              where: { device_token: { in: invalidTokens } },
            })
            .catch(() => null);
        }
      } catch (err: any) {
        this.logger.warn(`Expo Push API request failed: ${err?.message || err}`);
      }
    }

    return { sent };
  }

  getUserPreferences(userId: string) {
    if (!this.userPreferencesMap.has(userId)) {
      this.userPreferencesMap.set(userId, {
        global: {
          event_reminder_enabled: true,
          event_remind_days: 0,
          event_remind_hours: 6,
        },
        specific: {},
      });
    }
    return this.userPreferencesMap.get(userId)!;
  }

  getPreferences(userId: string) {
    return this.getUserPreferences(userId);
  }

  updatePreferences(userId: string, update: any) {
    const current = this.getUserPreferences(userId);
    if (update.global) {
      current.global = { ...current.global, ...update.global };
    }
    if (update.specific) {
      current.specific = { ...current.specific, ...update.specific };
    }
    if (update.entityId && update.settings) {
      current.specific[update.entityId] = {
        ...(current.specific[update.entityId] || {}),
        ...update.settings,
      };
    }
    this.userPreferencesMap.set(userId, current);
    return current;
  }

  /**
   * Check and deliver notifications for events (starting, reminder, ended)
   */
  async checkStartingEvents(userId: string) {
    try {
      const lastCleared = this.lastClearedTimestamps.get(userId) || 0;
      const now = new Date();
      // If user cleared notifications, do not recreate starting notifications for events that started before the clear action.
      // But events that start AFTER lastCleared will still trigger cleanly!
      const pastWindow = new Date(
        lastCleared > 0
          ? Math.max(Date.now() - 48 * 60 * 60 * 1000, lastCleared)
          : Date.now() - 48 * 60 * 60 * 1000
      );
      const in6Hours = new Date(Date.now() + 6 * 60 * 60 * 1000);
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

      // 1. Events user is participating in or hosting that have reached start time
      const startingEvents = await this.prisma.events.findMany({
        where: {
          deleted_at: null,
          starts_at: {
            lte: now,
            gte: pastWindow,
          },
          OR: [
            { creator_id: userId },
            { participants: { some: { user_id: userId } } },
          ],
        },
        select: {
          id: true,
          title: true,
          starts_at: true,
        },
      });

      for (const ev of startingEvents) {
        const existing = await this.prisma.notifications.findFirst({
          where: {
            user_id: userId,
            related_entity_type: 'event',
            related_entity_id: ev.id,
            type: 'event_reminder',
          },
        });

        if (!existing) {
          await this.prisma.notifications.create({
            data: {
              user_id: userId,
              type: 'event_reminder',
              title: 'Event Started',
              message: `Event "${ev.title}" has started!`,
              related_entity_type: 'event',
              related_entity_id: ev.id,
            },
          }).catch(() => null);
        }
      }

      // Clean up any stale legacy notifications containing 'in less than 6 hours'
      await this.prisma.notifications.deleteMany({
        where: {
          user_id: userId,
          message: { contains: 'in less than 6 hours' },
        },
      }).catch(() => null);

      const userPrefs = this.getUserPreferences(userId);

      // Helper to compute human-readable reminder string
      const getReminderTimeStr = (days: number, hours: number) => {
        if (days > 0 && hours > 0) {
          return `in ${days} day${days > 1 ? 's' : ''} and ${hours} hour${hours > 1 ? 's' : ''}`;
        }
        if (days > 0) {
          return `in ${days} day${days > 1 ? 's' : ''}`;
        }
        if (hours > 0) {
          return `in ${hours} hour${hours > 1 ? 's' : ''}`;
        }
        return 'now';
      };

      // 2. Events starting soon based on user's exact reminder setting
      if (userPrefs.global.event_reminder_enabled !== false) {
        const upcomingEvents = await this.prisma.events.findMany({
          where: {
            deleted_at: null,
            starts_at: {
              gte: now,
            },
            OR: [
              { creator_id: userId },
              { participants: { some: { user_id: userId } } },
            ],
          },
          select: { id: true, title: true, starts_at: true },
        });

        for (const ev of upcomingEvents) {
          const spec = userPrefs.specific[ev.id];
          if (spec && (spec.muted || spec.receive_notifications === false || spec.reminder_enabled === false)) {
            continue;
          }
          const days = spec?.remind_days ?? userPrefs.global.event_remind_days ?? 0;
          const hours = spec?.remind_hours ?? userPrefs.global.event_remind_hours ?? 6;
          const offsetMs = (days * 24 + hours) * 60 * 60 * 1000;
          const evStartTime = new Date(ev.starts_at).getTime();
          const triggerTime = evStartTime - offsetMs;

          if (now.getTime() >= triggerTime && now.getTime() < evStartTime) {
            const timeStr = getReminderTimeStr(days, hours);
            const existing = await this.prisma.notifications.findFirst({
              where: {
                user_id: userId,
                related_entity_type: 'event',
                related_entity_id: ev.id,
                type: 'event_reminder',
                title: 'Event Starting Soon',
              },
            });
            if (!existing) {
              await this.prisma.notifications.create({
                data: {
                  user_id: userId,
                  type: 'event_reminder',
                  title: 'Event Starting Soon',
                  message: `Event "${ev.title}" starts ${timeStr}!`,
                  related_entity_type: 'event',
                  related_entity_id: ev.id,
                },
              }).catch(() => null);
            }
          }
        }
      }

      // 3. Events ended (with multi-day message format if applicable)
      const endedEvents = await this.prisma.events.findMany({
        where: {
          deleted_at: null,
          ends_at: {
            lte: now,
            gte: pastWindow,
          },
          OR: [
            { creator_id: userId },
            { participants: { some: { user_id: userId } } },
          ],
        },
        select: { id: true, title: true, starts_at: true, ends_at: true },
      });

      for (const ev of endedEvents) {
        const existing = await this.prisma.notifications.findFirst({
          where: {
            user_id: userId,
            related_entity_type: 'event',
            related_entity_id: ev.id,
            type: 'event_ended' as any,
          },
        });
        if (!existing) {
          const startDate = new Date(ev.starts_at);
          const endDate = ev.ends_at ? new Date(ev.ends_at) : null;
          let msg = `Event "${ev.title}" has ended`;
          if (endDate && startDate.toDateString() !== endDate.toDateString()) {
            const nextDateStr = endDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
            const nextTimeStr = endDate.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
            msg = `event ended for the day next start date is ${nextDateStr} at ${nextTimeStr}`;
          }

          await this.prisma.notifications.create({
            data: {
              user_id: userId,
              type: 'event_ended' as any,
              title: 'Event Ended',
              message: msg,
              related_entity_type: 'event',
              related_entity_id: ev.id,
            },
          }).catch(() => null);
        }
      }
    } catch {
      // Non-blocking
    }
  }

  async getUnreadCount(userId: string) {
    await this.checkStartingEvents(userId);

    const count = await this.prisma.notifications.count({
      where: {
        user_id: userId,
        is_read: false,
      },
    });

    return {
      count,
      hasUnread: count > 0,
    };
  }

  async listNotifications(userId: string, query: NotificationQueryDto) {
    await this.checkStartingEvents(userId);

    const page = query.page || 1;
    const limit = query.limit || 20;
    const skip = (page - 1) * limit;

    const where: any = {
      user_id: userId,
    };

    if (query.unreadOnly) {
      where.is_read = false;
    }

    const [total, items] = await Promise.all([
      this.prisma.notifications.count({ where }),
      this.prisma.notifications.findMany({
        where,
        skip,
        take: limit,
        orderBy: { created_at: 'desc' },
      }),
    ]);

    const formatted = items.map((n) => ({
      id: n.id,
      userId: n.user_id,
      user_id: n.user_id,
      type: n.type,
      title: n.title,
      message: n.message,
      relatedEntityType: n.related_entity_type,
      related_entity_type: n.related_entity_type,
      relatedEntityId: n.related_entity_id,
      related_entity_id: n.related_entity_id,
      isRead: n.is_read,
      is_read: n.is_read,
      createdAt: n.created_at,
      created_at: n.created_at,
    }));

    return {
      data: formatted,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async markAsRead(id: string, userId: string) {
    const notification = await this.prisma.notifications.findFirst({
      where: { id, user_id: userId },
    });

    if (!notification) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Notification not found',
      });
    }

    const updated = await this.prisma.notifications.update({
      where: { id },
      data: { is_read: true },
    });

    return {
      ...updated,
      isRead: updated.is_read,
    };
  }

  async markAllAsRead(userId: string) {
    await this.prisma.notifications.updateMany({
      where: { user_id: userId, is_read: false },
      data: { is_read: true },
    });

    return { success: true };
  }

  async clearAll(userId: string) {
    this.lastClearedTimestamps.set(userId, Date.now());
    await this.prisma.notifications.updateMany({
      where: { user_id: userId, is_read: false },
      data: { is_read: true },
    }).catch(() => null);

    await this.prisma.notifications.deleteMany({
      where: { user_id: userId },
    });

    return { success: true };
  }

  async deleteNotification(id: string, userId: string) {
    const notification = await this.prisma.notifications.findFirst({
      where: { id, user_id: userId },
    });

    if (!notification) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Notification not found',
      });
    }

    await this.prisma.notifications.delete({
      where: { id },
    });

    return { success: true };
  }
}
