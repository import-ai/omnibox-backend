import KeyvRedis from '@keyv/redis';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import { CacheModule } from '@nestjs/cache-manager';
import {
  DynamicModule,
  Logger,
  MiddlewareConsumer,
  Module,
  NestModule,
} from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import Redis from 'ioredis';
import { Keyv } from 'keyv';
import {
  AcceptLanguageResolver,
  HeaderResolver,
  I18nModule,
  I18nValidationExceptionFilter,
  I18nValidationPipe,
  QueryResolver,
} from 'nestjs-i18n';
import { AgentStreamHooksModule } from 'omniboxd/agent-stream-hooks/agent-stream-hooks.module';
import { APIKeyModule } from 'omniboxd/api-key/api-key.module';
import { AppController } from 'omniboxd/app/app.controller';
import { AppConfigModule } from 'omniboxd/app-config/app-config.module';
import { ApplicationsModule } from 'omniboxd/applications/applications.module';
import { AttachmentsModule } from 'omniboxd/attachments/attachments.module';
import { AttributionReporterModule } from 'omniboxd/attribution/attribution-reporter.module';
import { AuthModule } from 'omniboxd/auth/auth.module';
import { OAuthProviderModule } from 'omniboxd/auth/oauth-provider/oauth-provider.module';
import { BehaviorModule } from 'omniboxd/behavior/behavior.module';
import { CaptchaModule } from 'omniboxd/captcha/captcha.module';
import { AtomicMemoryCache } from 'omniboxd/common/cache.service';
import { ConversationSharesModule } from 'omniboxd/conversation-shares/conversation-shares.module';
import { ConversationsModule } from 'omniboxd/conversations/conversations.module';
import { FeaturePreviewsModule } from 'omniboxd/feature-previews/feature-previews.module';
import { FilesModule } from 'omniboxd/files/files.module';
import { GroupsModule } from 'omniboxd/groups/groups.module';
import { SerializerInterceptor } from 'omniboxd/interceptor/serializer.interceptor';
import { SnakeCaseInterceptor } from 'omniboxd/interceptor/snake-case';
import { UserInterceptor } from 'omniboxd/interceptor/user.interceptor';
import { InvitationsModule } from 'omniboxd/invitations/invitations.module';
import { KafkaModule } from 'omniboxd/kafka/kafka.module';
import { MailModule } from 'omniboxd/mail/mail.module';
import { MessagesModule } from 'omniboxd/messages/messages.module';
import { AccessLogMiddleware } from 'omniboxd/middlewares/access-log.middleware';
import { ClientContextMiddleware } from 'omniboxd/middlewares/client-context.middleware';
import { Init1751900000000 } from 'omniboxd/migrations/1751900000000-init';
import { UserOptions1751904560034 } from 'omniboxd/migrations/1751904560034-user-options';
import { Tags1751905414493 } from 'omniboxd/migrations/1751905414493-tags';
import { UserBindings1752652489640 } from 'omniboxd/migrations/1752652489640-user-bindings.ts';
import { NullUserEmail1752814358259 } from 'omniboxd/migrations/1752814358259-null-user-email';
import { Shares1753866547335 } from 'omniboxd/migrations/1753866547335-shares';
import { SharesAllResources1754471311959 } from 'omniboxd/migrations/1754471311959-shares-all-resources';
import { ApiKeys1754550165406 } from 'omniboxd/migrations/1754550165406-api-keys';
import { ResourceAttachments1755059371000 } from 'omniboxd/migrations/1755059371000-resource-attachments';
import { AddTagIdsToResources1755248141570 } from 'omniboxd/migrations/1755248141570-add-tag-ids-to-resources';
import { CleanResourceNames1755396702021 } from 'omniboxd/migrations/1755396702021-clean-resource-names';
import { UpdateAttachmentUrls1755499552000 } from 'omniboxd/migrations/1755499552000-update-attachment-urls';
import { ScanResourceAttachments1755504936756 } from 'omniboxd/migrations/1755504936756-scan-resource-attachments';
import { Applications1756914379375 } from 'omniboxd/migrations/1756914379375-applications';
import { NullableUserId1757844448000 } from 'omniboxd/migrations/1757844448000-nullable-user-id';
import { AddShareIdToConversations1757844449000 } from 'omniboxd/migrations/1757844449000-add-share-id-to-conversations';
import { ShareUser1760171824000 } from 'omniboxd/migrations/1760171824000-share-user';
import { Files1761556143000 } from 'omniboxd/migrations/1761556143000-files';
import { AddFileIdToResources1761726974942 } from 'omniboxd/migrations/1761726974942-add-file-id-to-resources';
import { AddMetadataToUserBindings1762847685000 } from 'omniboxd/migrations/1762847685000-add-metadata-to-user-bindings';
import { UserUsernameNotNull1763533615604 } from 'omniboxd/migrations/1763533615604-user-username-not-null';
import { AddEnqueuedToTasks1765348624000 } from 'omniboxd/migrations/1765348624000-add-enqueued-to-tasks';
import { AddResourceIdToTasks1765443191000 } from 'omniboxd/migrations/1765443191000-add-resource-id-to-tasks';
import { AddNamespaceIdIndexToResources1766053289000 } from 'omniboxd/migrations/1766053289000-add-namespace-id-index-to-resources';
import { AddStatusToTasks1766127168000 } from 'omniboxd/migrations/1766127168000-add-status-to-tasks';
import { AddAdminRole1766339893375 } from 'omniboxd/migrations/1766339893375-add-admin-role';
import { AddPermanentDeletedAt1767441415360 } from 'omniboxd/migrations/1767441415360-add-permanent-deleted-at';
import { AddPhoneUniqueConstraint1768483850604 } from 'omniboxd/migrations/1768483850604-add-phone-unique-constraint';
import { StorageUsages1768556182000 } from 'omniboxd/migrations/1768556182000-storage-usages';
import { AddAttachmentSize1768560746946 } from 'omniboxd/migrations/1768560746946-add-attachment-size';
import { OAuthProvider1768569496828 } from 'omniboxd/migrations/1768569496828-oauth-provider';
import { AddInsufficientQuotaStatus1768569500000 } from 'omniboxd/migrations/1768569500000-add-insufficient-quota-status';
import { AddContentSizeToResources1769415718000 } from 'omniboxd/migrations/1769415718000-add-content-size-to-resources';
import { AddSizeToFiles1769415719000 } from 'omniboxd/migrations/1769415719000-add-size-to-files';
import { MakeSizeNullable1769478367000 } from 'omniboxd/migrations/1769478367000-make-size-nullable';
import { RenameVerifyCodeToKey1774965861436 } from 'omniboxd/migrations/1774965861436-rename-verify-code-to-key';
import { DeduplicateResourceNames1775666229211 } from 'omniboxd/migrations/1775666229211-deduplicate-resource-names';
import { AddNotifications1776070800000 } from 'omniboxd/migrations/1776070800000-add-notifications';
import { AddStatusEnqueuedIndexToTasks1776071000000 } from 'omniboxd/migrations/1776071000000-add-status-enqueued-index-to-tasks';
import { AddSmartFolders1779344088692 } from 'omniboxd/migrations/1779344088692-add-smart-folders';
import { AddLastHeartbeatToTasks1780652045516 } from 'omniboxd/migrations/1780652045516-add-last-heartbeat-to-tasks';
import { MigrateFileReaderTaskFunctions1781259717294 } from 'omniboxd/migrations/1781259717294-migrate-file-reader-task-functions';
import { AddWorkerIdToTasks1781511514000 } from 'omniboxd/migrations/1781511514000-add-worker-id-to-tasks';
import { ConversationShares1781600000000 } from 'omniboxd/migrations/1781600000000-conversation-shares';
import { AddNumSchedulesToTasks1784095735711 } from 'omniboxd/migrations/1784095735711-add-num-schedules-to-tasks';
import { BackfillUserEmailFromOauthBindings1784109716584 } from 'omniboxd/migrations/1784109716584-backfill-user-email-from-oauth-bindings';
import { FeaturePreviews1784521510168 } from 'omniboxd/migrations/1784521510168-feature-previews';
import { UserScopedFeaturePreviews1784629544658 } from 'omniboxd/migrations/1784629544658-user-scoped-feature-previews';
import { SplitFeaturePreviewEnabled1784710706445 } from 'omniboxd/migrations/1784710706445-split-feature-preview-enabled';
import { AddSystemNotifications1784803893255 } from 'omniboxd/migrations/1784803893255-add-system-notifications';
import { AddRssLinks1785152612959 } from 'omniboxd/migrations/1785152612959-add-rss-links';
import { AddRssPolling1785167264273 } from 'omniboxd/migrations/1785167264273-add-rss-polling';
import { AddRssItems1785215540513 } from 'omniboxd/migrations/1785215540513-add-rss-items';
import { AddParsedContentToRssItemContents1785232404377 } from 'omniboxd/migrations/1785232404377-add-parsed-content-to-rss-item-contents';
import { AddPubDateAndTitleToRssTables1785238404377 } from 'omniboxd/migrations/1785238404377-add-pub-date-and-title-to-rss-tables';
import { AddParseRetryToRssItemContents1785404258645 } from 'omniboxd/migrations/1785404258645-add-parse-retry-to-rss-item-contents';
import { AddResourceSorting1785725807283 } from 'omniboxd/migrations/1785725807283-add-resource-sorting';
import { AddManualSortUnspecifiedAt1786014524273 } from 'omniboxd/migrations/1786014524273-add-manual-sort-unspecified-at';
import { AddResourceSortPreferences1786156765110 } from 'omniboxd/migrations/1786156765110-add-resource-sort-preferences';
import { AddRetriedFromTaskIdToTasks1786412970105 } from 'omniboxd/migrations/1786412970105-add-retried-from-task-id-to-tasks';
import { AddRssItemResources1786534451795 } from 'omniboxd/migrations/1786534451795-add-rss-item-resources';
import { AddNamespaceParentIndexToResources1787654921509 } from 'omniboxd/migrations/1787654921509-add-namespace-parent-index-to-resources';
import { AddResourceComments1788162671606 } from 'omniboxd/migrations/1788162671606-add-resource-comments';
import { AddInitialSyncedAtToRssLinks1788255535304 } from 'omniboxd/migrations/1788255535304-add-initial-synced-at-to-rss-links';
import { AddResourceCommentAttachments1788345621847 } from 'omniboxd/migrations/1788345621847-add-resource-comment-attachments';
import { ConversationAttachments1788486051416 } from 'omniboxd/migrations/1788486051416-conversation-attachments';
import { AddAgentTokenCountsToMessages1788782074419 } from 'omniboxd/migrations/1788782074419-add-agent-token-counts-to-messages';
import { AllowMultipleCommentThreadsAtAnchor1788941872300 } from 'omniboxd/migrations/1788941872300-allow-multiple-comment-threads-at-anchor';
import { AccountCommentAttachments1789383186349 } from 'omniboxd/migrations/1789383186349-account-comment-attachments';
import { AddNamespaceMemberNicknameAndNotes1789704000000 } from 'omniboxd/migrations/1789704000000-add-namespace-member-nickname-and-notes';
import { AddResourceRevisions1790094055950 } from 'omniboxd/migrations/1790094055950-add-resource-revisions';
import { AddConversationHistoryIndex1790966111694 } from 'omniboxd/migrations/1790966111694-add-conversation-history-index';
import { AddTaskDedupIndexes1792142626851 } from 'omniboxd/migrations/1792142626851-add-task-dedup-indexes';
import { ConversationShareImages1792487655534 } from 'omniboxd/migrations/1792487655534-conversation-share-images';
import { ConversationShareResourceImages1792496161554 } from 'omniboxd/migrations/1792496161554-conversation-share-resource-images';
import { AddDocumentComments1792575770997 } from 'omniboxd/migrations/1792575770997-add-document-comments';
import { AddMemberDisplayNameSnapshot1793012728794 } from 'omniboxd/migrations/1793012728794-add-member-display-name-snapshot';
import { AddResourceContributors1793086632487 } from 'omniboxd/migrations/1793086632487-add-resource-contributors';
import { AddApplicationBoundAt1793186335736 } from 'omniboxd/migrations/1793186335736-add-application-bound-at';
import { AddUserLookupIndexes1793844103185 } from 'omniboxd/migrations/1793844103185-add-user-lookup-indexes';
import { AddBehaviorActions1794377884056 } from 'omniboxd/migrations/1794377884056-add-behavior-actions';
import { AddRegistrationNamespaceIdToUsers1796203636634 } from 'omniboxd/migrations/1796203636634-add-registration-namespace-id-to-users';
import { ResourceParseIndex1798100000000 } from 'omniboxd/migrations/1798100000000-resource-parse-index';
import { AddAnswerFeedback1798525690855 } from 'omniboxd/migrations/1798525690855-add-answer-feedback';
import { AddAnswerFeedbackEventJobs1798612589461 } from 'omniboxd/migrations/1798612589461-add-answer-feedback-event-jobs';
import { NamespaceResourcesModule } from 'omniboxd/namespace-resources/namespace-resources.module';
import { NamespaceTasksModule } from 'omniboxd/namespace-tasks/namespace-tasks.module';
import { NamespacesModule } from 'omniboxd/namespaces/namespaces.module';
import { NotificationsModule } from 'omniboxd/notifications/notifications.module';
import { OpenAPIModule } from 'omniboxd/open-api/open-api.module';
import { PermissionsModule } from 'omniboxd/permissions/permissions.module';
import { PhoneModule } from 'omniboxd/phone/phone.module';
import { otpThrottlerOptions } from 'omniboxd/rate-limit/rate-limit.config';
import { ResourceTagsModule } from 'omniboxd/resource-tags/resource-tags.module';
import { ResourcesModule } from 'omniboxd/resources/resources.module';
import { RssModule } from 'omniboxd/rss/rss.module';
import { SearchModule } from 'omniboxd/search/search.module';
import { SeoModule } from 'omniboxd/seo/seo.module';
import { SharedResourceTagsModule } from 'omniboxd/shared-resource-tags/shared-resource-tags.module';
import { SharedResourcesModule } from 'omniboxd/shared-resources/shared-resources.module';
import { SharesModule } from 'omniboxd/shares/shares.module';
import { SmartFoldersModule } from 'omniboxd/smart-folders/smart-folders.module';
import { SubscribeMessageModule } from 'omniboxd/subscribe-message/subscribe-message.module';
import { TagModule } from 'omniboxd/tag/tag.module';
import { TaskRetryModule } from 'omniboxd/task-retry/task-retry.module';
import { TasksModule } from 'omniboxd/tasks/tasks.module';
import { TelemetryModule } from 'omniboxd/telemetry';
import { TraceModule } from 'omniboxd/trace/trace.module';
import { UserModule } from 'omniboxd/user/user.module';
import { isEmpty } from 'omniboxd/utils/is-empty';
import { WizardModule } from 'omniboxd/wizard/wizard.module';
import { WizardUrlProviderModule } from 'omniboxd/wizard-url-provider/wizard-url-provider.module';
import * as path from 'path';
import { SnakeNamingStrategy } from 'typeorm-naming-strategies';

@Module({})
export class AppModule implements NestModule {
  static forRoot(extraMigrations: Array<new () => any> = []): DynamicModule {
    return {
      module: AppModule,
      controllers: [AppController],
      providers: [
        {
          provide: APP_PIPE,
          useValue: new I18nValidationPipe({
            transform: true,
            // whitelist: true,
            // forbidNonWhitelisted: true,
          }),
        },
        {
          provide: APP_INTERCEPTOR,
          useClass: SnakeCaseInterceptor,
        },
        {
          provide: APP_INTERCEPTOR,
          useClass: SerializerInterceptor,
        },
        {
          provide: APP_INTERCEPTOR,
          useClass: UserInterceptor,
        },
        {
          provide: APP_FILTER,
          useValue: new I18nValidationExceptionFilter({
            detailedErrors: false,
          }),
        },
      ],
      imports: [
        ConfigModule.forRoot({
          cache: true,
          isGlobal: true,
        }),
        ScheduleModule.forRoot(),
        I18nModule.forRoot({
          fallbackLanguage: 'en',
          loaderOptions: {
            path: path.resolve(__dirname, '../i18n/'),
            watch: true,
          },
          resolvers: [
            { use: QueryResolver, options: ['lang'] },
            new HeaderResolver(['x-lang']),
            AcceptLanguageResolver,
          ],
        }),
        AttributionReporterModule,
        TelemetryModule,
        KafkaModule,
        TagModule,
        ResourceTagsModule,
        MailModule,
        AuthModule,
        OAuthProviderModule,
        UserModule,
        APIKeyModule,
        NamespacesModule,
        NamespaceResourcesModule,
        NamespaceTasksModule,
        ResourcesModule,
        TaskRetryModule,
        TasksModule,
        WizardModule,
        GroupsModule,
        PermissionsModule,
        ConversationsModule,
        ConversationSharesModule,
        MessagesModule,
        SearchModule,
        InvitationsModule,
        AttachmentsModule,
        SharesModule,
        SharedResourcesModule,
        SeoModule,
        PhoneModule,
        CaptchaModule,
        TraceModule,
        BehaviorModule,
        ApplicationsModule,
        FilesModule,
        OpenAPIModule,
        SubscribeMessageModule,
        AppConfigModule,
        FeaturePreviewsModule,
        WizardUrlProviderModule,
        AgentStreamHooksModule,
        NotificationsModule,
        SmartFoldersModule,
        RssModule,
        SharedResourceTagsModule,
        ThrottlerModule.forRootAsync({
          imports: [ConfigModule],
          inject: [ConfigService],
          useFactory: (config: ConfigService) => {
            const redisUrl = config.get<string>('OBB_REDIS_URL', '');
            if (isEmpty(redisUrl)) {
              // Like the cache below, no Redis URL means in-process counting.
              return { throttlers: [otpThrottlerOptions(config)] };
            }

            const logger = new Logger('ThrottlerRedis');
            const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
            // ioredis keeps reconnecting on its own; without a listener every
            // failed attempt is dumped to stderr as an unhandled error event.
            // A refused connection arrives as an AggregateError with an empty
            // message, so fall back to its code and inner errors.
            redis.on(
              'error',
              (error: Error & { code?: string; errors?: Error[] }) => {
                const reason =
                  error.message ||
                  error.code ||
                  error.errors?.[0]?.message ||
                  String(error);
                logger.error(`Redis error: ${reason}`);
              },
            );

            return {
              throttlers: [otpThrottlerOptions(config)],
              storage: new ThrottlerStorageRedisService(redis),
            };
          },
        }),
        CacheModule.registerAsync({
          isGlobal: true,
          imports: [ConfigModule],
          inject: [ConfigService],
          useFactory: (config: ConfigService) => {
            const redisUrl = config.get<string>('OBB_REDIS_URL');

            return {
              stores: [
                new Keyv({
                  store: isEmpty(redisUrl)
                    ? new AtomicMemoryCache({ ttl: 60000, lruSize: 5000 })
                    : new KeyvRedis(redisUrl),
                }),
              ],
            };
          },
        }),
        TypeOrmModule.forRootAsync({
          imports: [ConfigModule],
          inject: [ConfigService],
          useFactory: (config: ConfigService) => ({
            type: 'postgres',
            url: config.get('OBB_POSTGRES_URL'),
            logging: config.get('OBB_DB_LOGGING') === 'true',
            synchronize: config.get('OBB_DB_SYNC') === 'true',
            autoLoadEntities: true,
            maxQueryExecutionTime: config.get('OBB_DB_EXEC_TIME', 0),
            migrations: [
              ResourceParseIndex1798100000000,
              AddBehaviorActions1794377884056,
              AddConversationHistoryIndex1790966111694,
              Init1751900000000,
              Tags1751905414493,
              UserOptions1751904560034,
              UserBindings1752652489640,
              NullUserEmail1752814358259,
              Shares1753866547335,
              ApiKeys1754550165406,
              ResourceAttachments1755059371000,
              AddTagIdsToResources1755248141570,
              CleanResourceNames1755396702021,
              UpdateAttachmentUrls1755499552000,
              ScanResourceAttachments1755504936756,
              SharesAllResources1754471311959,
              Applications1756914379375,
              NullableUserId1757844448000,
              AddShareIdToConversations1757844449000,
              ShareUser1760171824000,
              Files1761556143000,
              AddFileIdToResources1761726974942,
              UserUsernameNotNull1763533615604,
              AddMetadataToUserBindings1762847685000,
              AddEnqueuedToTasks1765348624000,
              AddResourceIdToTasks1765443191000,
              AddAdminRole1766339893375,
              AddNamespaceIdIndexToResources1766053289000,
              AddStatusToTasks1766127168000,
              AddPermanentDeletedAt1767441415360,
              AddPhoneUniqueConstraint1768483850604,
              OAuthProvider1768569496828,
              StorageUsages1768556182000,
              AddAttachmentSize1768560746946,
              AddInsufficientQuotaStatus1768569500000,
              AddContentSizeToResources1769415718000,
              AddSizeToFiles1769415719000,
              MakeSizeNullable1769478367000,
              RenameVerifyCodeToKey1774965861436,
              AddNotifications1776070800000,
              AddStatusEnqueuedIndexToTasks1776071000000,
              DeduplicateResourceNames1775666229211,
              AddSmartFolders1779344088692,
              AddLastHeartbeatToTasks1780652045516,
              MigrateFileReaderTaskFunctions1781259717294,
              AddWorkerIdToTasks1781511514000,
              ConversationShares1781600000000,
              AddNumSchedulesToTasks1784095735711,
              BackfillUserEmailFromOauthBindings1784109716584,
              FeaturePreviews1784521510168,
              UserScopedFeaturePreviews1784629544658,
              SplitFeaturePreviewEnabled1784710706445,
              AddSystemNotifications1784803893255,
              AddRssLinks1785152612959,
              AddRssPolling1785167264273,
              AddRssItems1785215540513,
              AddParsedContentToRssItemContents1785232404377,
              AddPubDateAndTitleToRssTables1785238404377,
              AddParseRetryToRssItemContents1785404258645,
              AddResourceSorting1785725807283,
              AddManualSortUnspecifiedAt1786014524273,
              AddResourceSortPreferences1786156765110,
              AddRetriedFromTaskIdToTasks1786412970105,
              AddRssItemResources1786534451795,
              AddNamespaceParentIndexToResources1787654921509,
              AddResourceComments1788162671606,
              AddInitialSyncedAtToRssLinks1788255535304,
              AddResourceCommentAttachments1788345621847,
              ConversationAttachments1788486051416,
              AddAgentTokenCountsToMessages1788782074419,
              AllowMultipleCommentThreadsAtAnchor1788941872300,
              AccountCommentAttachments1789383186349,
              AddNamespaceMemberNicknameAndNotes1789704000000,
              AddResourceRevisions1790094055950,
              AddTaskDedupIndexes1792142626851,
              ConversationShareImages1792487655534,
              ConversationShareResourceImages1792496161554,
              AddDocumentComments1792575770997,
              AddMemberDisplayNameSnapshot1793012728794,
              AddResourceContributors1793086632487,
              AddApplicationBoundAt1793186335736,
              AddUserLookupIndexes1793844103185,
              AddRegistrationNamespaceIdToUsers1796203636634,
              AddAnswerFeedback1798525690855,
              AddAnswerFeedbackEventJobs1798612589461,
              ...extraMigrations,
            ],
            migrationsRun: true,
            migrationsTransactionMode: 'each',
            namingStrategy: new SnakeNamingStrategy(),
          }),
        }),
      ],
    };
  }

  configure(consumer: MiddlewareConsumer) {
    consumer.apply(ClientContextMiddleware, AccessLogMiddleware).forRoutes('*');
  }
}
