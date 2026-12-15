import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Query,
  Body,
} from '@nestjs/common';
import { NotificationsService } from './notifications.service';
import { CurrentUser } from '@/core/decorators/current-user.decorator';
import { ZodValidationPipe } from '@/core/pipes/zod-validation.pipe';
import { uuidSchema } from '@/core/utils/zod-utils';
import {
  notificationQuerySchema,
  NotificationQueryDto,
  registerDeviceSchema,
  RegisterDeviceDto,
  unregisterDeviceSchema,
  UnregisterDeviceDto,
} from './dto';

@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Post('devices')
  async registerDevice(
    @CurrentUser() user: any,
    @Body(new ZodValidationPipe(registerDeviceSchema)) dto: RegisterDeviceDto,
  ) {
    return this.notificationsService.registerDevice(user.id, dto);
  }

  @Delete('devices')
  async unregisterDevice(
    @CurrentUser() user: any,
    @Query('token') queryToken?: string,
    @Body() body?: any,
  ) {
    const token = queryToken || body?.token;
    if (!token || typeof token !== 'string' || !token.trim()) {
      return { unregistered: false };
    }
    return this.notificationsService.unregisterDevice(user.id, { token: token.trim() });
  }

  @Get('unread-count')
  async unreadCount(@CurrentUser() user: any) {
    return this.notificationsService.getUnreadCount(user.id);
  }

  @Get()
  async list(
    @CurrentUser() user: any,
    @Query(new ZodValidationPipe(notificationQuerySchema)) query: NotificationQueryDto,
  ) {
    return this.notificationsService.listNotifications(user.id, query);
  }

  @Patch('read-all')
  async markAllRead(@CurrentUser() user: any) {
    return this.notificationsService.markAllAsRead(user.id);
  }

  @Patch(':id/read')
  async markRead(
    @Param('id', new ZodValidationPipe(uuidSchema)) id: string,
    @CurrentUser() user: any,
  ) {
    return this.notificationsService.markAsRead(id, user.id);
  }

  @Delete('clear-all')
  async clearAll(@CurrentUser() user: any) {
    return this.notificationsService.clearAll(user.id);
  }

  @Get('preferences')
  async getPreferences(@CurrentUser() user: any) {
    return this.notificationsService.getPreferences(user.id);
  }

  @Patch('preferences')
  async updatePreferences(@CurrentUser() user: any, @Body() body: any) {
    return this.notificationsService.updatePreferences(user.id, body);
  }

  @Delete(':id')
  async deleteNotification(
    @Param('id', new ZodValidationPipe(uuidSchema)) id: string,
    @CurrentUser() user: any,
  ) {
    return this.notificationsService.deleteNotification(id, user.id);
  }
}
