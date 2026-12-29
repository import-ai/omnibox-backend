import { Task } from 'omniboxd/tasks/tasks.entity';
import { bigintStringToNumber } from 'omniboxd/utils/bigint-utils';

class TaskDtoBase {
  id: string;
  namespace_id: string;
  user_id: string;
  priority: number;
  function: string;
  status: string;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  ended_at: string | null;
  canceled_at: string | null;
  resource_id?: string;
  retried_from_task_id: string | null;
  failure_code?: string;

  protected static setValue(obj: TaskDtoBase, task: Task) {
    obj.id = task.id;
    obj.namespace_id = task.namespaceId;
    obj.user_id = task.userId;
    obj.priority = bigintStringToNumber(task.priority);
    obj.function = task.function;
    obj.status = task.status;
    obj.created_at = task.createdAt.toISOString();
    obj.updated_at = task.updatedAt.toISOString();
    obj.started_at = task.startedAt?.toISOString() || null;
    obj.ended_at = task.endedAt?.toISOString() || null;
    obj.canceled_at = task.canceledAt?.toISOString() || null;
    obj.resource_id = task.resourceId || task.payload?.resource_id;
    obj.retried_from_task_id = task.retriedFromTaskId ?? null;
    const code = task.exception?.details?.code ?? task.exception?.code;
    if (
      [
        'INSUFFICIENT_CREDITS',
        'INSUFFICIENT_QUOTA',
        'FILE_SIZE_LIMIT_EXCEEDED',
        'DOC_PARSE_LIMIT_EXCEEDED',
        'VIDEO_AUDIO_PARSE_LIMIT_EXCEEDED',
      ].includes(code)
    )
      obj.failure_code = code;
  }
}

export class InternalResourceTaskDto {
  id: string;
  function: string;
  status: string;

  static fromTaskMeta(task: TaskMetaDto): InternalResourceTaskDto {
    const dto = new InternalResourceTaskDto();
    dto.id = task.id;
    dto.function = task.function;
    dto.status = task.status;
    return dto;
  }
}

export class InternalTaskDto extends TaskDtoBase {
  payload: Record<string, any> | null;
  input: Record<string, any>;
  output: Record<string, any> | null;
  exception: Record<string, any> | null;

  static fromEntity(task: Task): InternalTaskDto {
    const dto = new InternalTaskDto();
    this.setValue(dto, task);

    dto.payload = task.payload;
    dto.input = task.input;
    dto.output = task.output;
    dto.exception = task.exception;
    return dto;
  }
}

const EXCLUDED_TASK_ATTR_KEYS = new Set([
  'trace_headers',
  'delivery_next_tasks',
]);

export class TaskMetaDto extends TaskDtoBase {
  attrs: Record<string, any> | null;
  canCancel?: boolean;
  canRerun?: boolean;
  canRedirect?: boolean;

  protected static setValue(obj: TaskMetaDto, task: Task) {
    super.setValue(obj, task);

    if (task.payload) {
      obj.attrs = {};
      for (const [key, value] of Object.entries(task.payload)) {
        if (!EXCLUDED_TASK_ATTR_KEYS.has(key)) {
          obj.attrs[key] = value;
        }
      }
    }
  }

  static fromEntity(task: Task): TaskMetaDto {
    const dto = new TaskMetaDto();
    this.setValue(dto, task);
    return dto;
  }

  toRedacted(): TaskMetaDto {
    const dto = new TaskMetaDto();
    dto.id = this.id;
    dto.namespace_id = this.namespace_id;
    dto.user_id = this.user_id;
    dto.priority = this.priority;
    dto.function = this.function;
    dto.status = this.status;
    dto.created_at = this.created_at;
    dto.updated_at = this.updated_at;
    dto.started_at = this.started_at;
    dto.ended_at = this.ended_at;
    dto.canceled_at = this.canceled_at;
    dto.retried_from_task_id = this.retried_from_task_id;
    if (this.failure_code !== undefined) {
      dto.failure_code = this.failure_code;
    } else {
      delete dto.failure_code;
    }
    delete dto.resource_id;
    dto.attrs = null;
    dto.canCancel = false;
    dto.canRerun = false;
    dto.canRedirect = false;
    return dto;
  }
}

export class TaskDto extends TaskMetaDto {
  input: Record<string, any>;
  output: Record<string, any> | null;
  exception: Record<string, any> | null;

  static fromEntity(task: Task): TaskDto {
    const dto = new TaskDto();
    this.setValue(dto, task);

    dto.input = task.input;
    dto.output = task.output;
    dto.exception = task.exception;
    return dto;
  }
}
