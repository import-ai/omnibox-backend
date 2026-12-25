import { Expose } from 'class-transformer';
import { IsBoolean, IsOptional } from 'class-validator';
import type { TaskDto } from 'omniboxd/tasks/dto/task.dto';
export class RetryResourceReqDto {
  @Expose({ name: 'pre_check' }) @IsOptional() @IsBoolean() preCheck?: boolean;
}
export interface PreCheckResult {
  allowed: boolean;
  code: string | null;
  tier?: string;
  is_owner?: boolean;
  usage_type?: string | null;
  requested_amount?: number;
  limit_amount?: number;
  remaining_amount?: number;
}
export interface RetryResourceResDto {
  tasks: TaskDto[];
  pre_check: PreCheckResult;
}
