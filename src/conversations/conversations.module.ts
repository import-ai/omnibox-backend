import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConversationSharesModule } from 'omniboxd/conversation-shares/conversation-shares.module';
import { ConversationsController } from 'omniboxd/conversations/conversations.controller';
import { ConversationsService } from 'omniboxd/conversations/conversations.service';
import { Conversation } from 'omniboxd/conversations/entities/conversation.entity';
import { InternalConversationsController } from 'omniboxd/conversations/internal.conversations.controller';
import { SharedConversationsController } from 'omniboxd/conversations/shared-conversations.controller';
import { SharesModule } from 'omniboxd/shares/shares.module';
import { TasksModule } from 'omniboxd/tasks/tasks.module';
import { WizardAPIModule } from 'omniboxd/wizard-api/wizard-api.module';

import { MessagesModule } from '../messages/messages.module';
import { NamespacesModule } from '../namespaces/namespaces.module';
import { UserModule } from '../user/user.module';
import { AnswerFeedbackService } from './answer-feedback.service';
import { ConversationHistoryService } from './conversation-history.service';

@Module({
  imports: [
    WizardAPIModule,
    MessagesModule,
    NamespacesModule,
    UserModule,
    TasksModule,
    SharesModule,
    ConversationSharesModule,
    TypeOrmModule.forFeature([Conversation]),
  ],
  providers: [
    ConversationsService,
    ConversationHistoryService,
    AnswerFeedbackService,
  ],
  controllers: [
    ConversationsController,
    SharedConversationsController,
    InternalConversationsController,
  ],
  exports: [ConversationsService],
})
export class ConversationsModule {}
