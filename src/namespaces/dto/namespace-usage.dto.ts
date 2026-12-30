import { Expose, Type } from 'class-transformer';

import { NamespaceTier } from './namespace-tier.enum';

export class NamespaceSubscriptionValidityDto {
  @Expose()
  expired: boolean;

  @Expose({ name: 'expire_date' })
  expireDate: string | null;
}

export class NamespaceUsageDto {
  @Expose({ name: 'tier' })
  tier: NamespaceTier = NamespaceTier.FREE;

  @Expose({ name: 'is_extra_space' })
  isExtraSpace: boolean = false;

  @Expose({ name: 'storage_quota' })
  storageQuota: number = 0;

  @Expose({ name: 'storage_usage' })
  storageUsage: number = 0;

  @Expose({ name: 'task_priority' })
  taskPriority: number = 1;

  @Expose({ name: 'task_parallelism' })
  taskParallelism: number = 1;

  @Expose({ name: 'file_upload_size_limit' })
  fileUploadSizeLimit: number = 10 * 1024 * 1024;

  @Expose({ name: 'trash_retention_days' })
  trashRetentionDays: number = 7;

  @Expose({ name: 'open_api_qps_limit' })
  openApiQpsLimit: number = 0;

  @Expose({ name: 'open_api_requests_per_24h' })
  openApiRequestsPer24h: number = 0;

  @Expose({ name: 'search_rule_limit' })
  searchRuleLimit: number = 3;

  @Expose({ name: 'version_history_limit' })
  versionHistoryLimit: number = 3;

  @Expose({ name: 'readonly' })
  readonly: boolean = false;

  @Expose({ name: 'smart_folder_private_limit' })
  smartFolderPrivateLimit: number = 1;

  @Expose({ name: 'smart_folder_team_limit' })
  smartFolderTeamLimit: number = 1;

  @Expose({ name: 'smart_folder_rule_limit' })
  smartFolderRuleLimit: number = 3;

  @Expose({ name: 'rss_link_limit' })
  rssLinkLimit: number = 1;

  @Expose({ name: 'rss_folder_private_limit' })
  rssFolderPrivateLimit: number = 1;

  @Expose({ name: 'rss_folder_team_limit' })
  rssFolderTeamLimit: number = 1;

  @Expose({ name: 'agent_credits_total' })
  agentCreditsTotal: number = 0;

  @Expose()
  @Type(() => NamespaceSubscriptionValidityDto)
  basic?: NamespaceSubscriptionValidityDto;

  @Expose()
  @Type(() => NamespaceSubscriptionValidityDto)
  premium?: NamespaceSubscriptionValidityDto;

  @Expose()
  @Type(() => NamespaceSubscriptionValidityDto)
  go?: NamespaceSubscriptionValidityDto;

  @Expose()
  @Type(() => NamespaceSubscriptionValidityDto)
  pro?: NamespaceSubscriptionValidityDto;

  @Expose()
  @Type(() => NamespaceSubscriptionValidityDto)
  max?: NamespaceSubscriptionValidityDto;
}
