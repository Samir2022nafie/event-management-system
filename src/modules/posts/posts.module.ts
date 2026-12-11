import { Module } from '@nestjs/common';
import { PostsService } from './posts.service';
import { CommunityPostsController } from './community-posts.controller';
import { EventPostsController } from './event-posts.controller';
import { PostsController } from './posts.controller';

@Module({
  controllers: [CommunityPostsController, EventPostsController, PostsController],
  providers: [PostsService],
  exports: [PostsService],
})
export class PostsModule {}
