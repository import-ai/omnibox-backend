import type { IncomingHttpHeaders } from 'node:http';

import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseInterceptors,
} from '@nestjs/common';
import { UserId } from 'omniboxd/decorators/user-id.decorator';
import { ChatClientCompatibilityInterceptor } from 'omniboxd/interceptor/chat-client-compatibility.interceptor';

import { AnswerFeedbackService } from './answer-feedback.service';
import { answerFeedbackContext } from './answer-feedback-context';
import { ConversationHistoryService } from './conversation-history.service';
import { ConversationsService } from './conversations.service';
import { AnswerFeedbackRequestDto } from './dto/answer-feedback.dto';
import { ConversationDetailDto } from './dto/conversation-detail.dto';
import {
  ConversationPageQueryDto,
  MessageDetailsQueryDto,
} from './dto/conversation-page.dto';
import { ConversationSummaryDto } from './dto/conversation-summary.dto';
import { UpdateConversationDto } from './dto/update-conversation.dto';

@Controller('api/v1/namespaces/:namespaceId/conversations')
@UseInterceptors(ChatClientCompatibilityInterceptor)
export class ConversationsController {
  constructor(
    private readonly conversationsService: ConversationsService,
    private readonly history: ConversationHistoryService,
    private readonly feedback: AnswerFeedbackService,
  ) {}

  @Get()
  async list(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('order') order?: string,
  ): Promise<{
    total: number;
    data: ConversationSummaryDto[];
  }> {
    return await this.conversationsService.listSummary(namespaceId, userId, {
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
      order,
    });
  }

  @Post()
  async create(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
  ) {
    return await this.conversationsService.create(namespaceId, userId);
  }

  @Patch(':id')
  async update(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('id') id: string,
    @Body() updateConversationDto: UpdateConversationDto,
  ) {
    await this.conversationsService.update(
      namespaceId,
      id,
      userId,
      updateConversationDto.title,
    );
  }

  @Put(':id/messages/:messageId/feedback')
  saveFeedback(
    @Param('namespaceId') namespaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @UserId() userId: string,
    @Body() input: AnswerFeedbackRequestDto,
    @Headers() headers?: IncomingHttpHeaders,
    @Query('expected_revision', new ParseIntPipe({ optional: true }))
    expectedRevision?: number,
  ) {
    return this.feedback.save(
      namespaceId,
      id,
      userId,
      messageId,
      input,
      answerFeedbackContext(headers),
      expectedRevision,
    );
  }

  @Get(':id/messages')
  async page(
    @Param('namespaceId') namespaceId: string,
    @Param('id') id: string,
    @UserId() userId: string,
    @Query() query: ConversationPageQueryDto,
  ) {
    const page = await this.history.page(namespaceId, id, userId, query);
    return this.feedback.attach(userId, id, page);
  }

  @Get(':id/messages/details')
  async details(
    @Param('namespaceId') namespaceId: string,
    @Param('id') id: string,
    @UserId() userId: string,
    @Query() query: MessageDetailsQueryDto,
  ) {
    const details = await this.history.details(
      namespaceId,
      id,
      userId,
      query.ids,
    );
    return this.feedback.attach(userId, id, details);
  }

  @Get(':id')
  async get(
    @Param('namespaceId') namespaceId: string,
    @Param('id') id: string,
    @UserId() userId: string,
  ): Promise<ConversationDetailDto> {
    const conversation = await this.conversationsService.getConversationForUser(
      namespaceId,
      id,
      userId,
    );
    return this.feedback.attach(userId, id, conversation);
  }

  @Post(':id/title')
  async createTitle(
    @Param('namespaceId') namespaceId: string,
    @Param('id') id: string,
    @UserId() userId: string,
  ) {
    return await this.conversationsService.createTitle(namespaceId, id, userId);
  }

  @Delete(':id')
  async remove(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('id') conversationId: string,
  ) {
    return await this.conversationsService.remove(
      namespaceId,
      userId,
      conversationId,
    );
  }

  @Post(':id/restore')
  async restore(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('id') conversationId: string,
  ) {
    return await this.conversationsService.restore(
      namespaceId,
      userId,
      conversationId,
    );
  }
}
