import { Task, TaskStatus } from './tasks.entity';
export type ResourceParseStatus = {
  parse_status: 'limited' | 'failed' | 'parsing' | null;
  parse_failure_code: string | null;
};
const codes = new Set([
  'FILE_SIZE_LIMIT_EXCEEDED',
  'DOC_PARSE_LIMIT_EXCEEDED',
  'VIDEO_AUDIO_PARSE_LIMIT_EXCEEDED',
  'INSUFFICIENT_CREDITS',
  'INSUFFICIENT_QUOTA',
]);
export function parseStatus(rows: Task[]): ResourceParseStatus {
  const replaced = new Set(rows.map((r) => r.retriedFromTaskId));
  const live = rows.filter((r) => !replaced.has(r.id));
  if (
    live.some(
      (r) =>
        r.status === TaskStatus.PENDING ||
        r.status === TaskStatus.RUNNING ||
        (r.status === TaskStatus.FINISHED &&
          r.payload?.delivery_pending === true),
    )
  )
    return { parse_status: 'parsing', parse_failure_code: null };
  const last = live[0];
  const code = last?.exception?.details?.code ?? last?.exception?.code;
  if (last?.status === TaskStatus.INSUFFICIENT_QUOTA || codes.has(code))
    return {
      parse_status: 'limited',
      parse_failure_code: codes.has(code) ? code : 'INSUFFICIENT_CREDITS',
    };
  return {
    parse_status:
      last &&
      [TaskStatus.ERROR, TaskStatus.TIMEOUT, TaskStatus.CANCELED].includes(
        last.status,
      )
        ? 'failed'
        : null,
    parse_failure_code: null,
  };
}
