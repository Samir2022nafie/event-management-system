import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
} from '@nestjs/common';
import { PostsService } from './posts.service';
import { CurrentUser } from '@/core/decorators/current-user.decorator';
import { Public } from '@/core/decorators/public.decorator';
import { ZodValidationPipe } from '@/core/pipes/zod-validation.pipe';
import { uuidSchema } from '@/core/utils/zod-utils';
import {
  createPostSchema,
  CreatePostDto,
  postQuerySchema,
  PostQueryDto,
} from './dto';

@Controller('events/:eventId/posts')
export class EventPostsController {
  constructor(private readonly postsService: PostsService) {}

  @Post()
  async create(
    @Param('eventId', new ZodValidationPipe(uuidSchema)) eventId: string,
    @CurrentUser() user: any,
    @Body(new ZodValidationPipe(createPostSchema)) dto: CreatePostDto,
  ) {
    return this.postsService.createForEvent(eventId, user.id, dto);
  }

  @Public()
  @Get()
  async findAll(
    @Param('eventId', new ZodValidationPipe(uuidSchema)) eventId: string,
    @Query(new ZodValidationPipe(postQuerySchema)) query: PostQueryDto,
    @CurrentUser() user?: any,
  ) {
    return this.postsService.findAllByEvent(eventId, query, user?.id);
  }
}
