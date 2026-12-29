import { Base } from 'omniboxd/common/base.entity';
import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

export enum TaskStatus {
  PENDING = 'pending',
  RUNNING = 'running',
  FINISHED = 'finished',
  ERROR = 'error',
  CANCELED = 'canceled',
  TIMEOUT = 'timeout',
  INSUFFICIENT_QUOTA = 'insufficient_quota',
}

@Entity('tasks')
export class Task extends Base {
  @PrimaryGeneratedColumn()
  id: string;

  @Column()
  namespaceId: string;

  @Column()
  userId: string;

  @Column('bigint', { default: '5' })
  priority: string;

  @Column()
  function: string;

  @Column('jsonb')
  input: Record<string, any>;

  @Column('jsonb', { nullable: true })
  payload: Record<string, any> | null;

  @Column('jsonb', { nullable: true })
  output: Record<string, any> | null;

  @Column('jsonb', { nullable: true })
  exception: Record<string, any> | null;

  @Column('timestamptz', { nullable: true })
  startedAt: Date | null;

  @Column('timestamptz', { nullable: true })
  endedAt: Date | null;

  @Column('timestamptz', { nullable: true })
  canceledAt: Date | null;

  @Column('timestamptz', { nullable: true, default: null })
  lastHeartbeat: Date | null;

  @Column('varchar', { nullable: true })
  resourceId: string | null;

  @Column('varchar', { nullable: true, default: null })
  workerId: string | null;

  @Column('enum', { enum: TaskStatus, default: TaskStatus.PENDING })
  status: TaskStatus;

  @Column('int', { default: 0 })
  numSchedules: number;

  /**
   * The task this one was emitted to replace, set when a failed or canceled
   * task is rerun. It is the only signal that an attempt has been retried:
   * without it a stale one is indistinguishable from an unrelated re-run of the
   * same function.
   */
  @Column('uuid', { nullable: true, default: null })
  retriedFromTaskId: string | null;
}

// Blank retries and follow-up tasks have no superseded task of their own.
export function isResourceRetry(task: Task): boolean {
  return !!task.retriedFromTaskId || task.payload?.resource_retry === true;
}
