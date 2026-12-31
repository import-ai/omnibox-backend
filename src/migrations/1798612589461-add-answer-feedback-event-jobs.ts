import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAnswerFeedbackEventJobs1798612589461 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE answer_feedback_operations
        ADD COLUMN event_context jsonb,
        ADD COLUMN event_uuid uuid,
        ADD COLUMN attempt_count integer NOT NULL DEFAULT 0,
        ADD COLUMN next_attempt_at timestamptz,
        ADD COLUMN sent_at timestamptz,
        ADD COLUMN last_status integer
    `);
    await runner.query(`
      CREATE UNIQUE INDEX answer_feedback_event_uuid ON answer_feedback_operations (event_uuid)
      WHERE event_uuid IS NOT NULL
    `);
    await runner.query(`
      CREATE INDEX answer_feedback_event_pending ON answer_feedback_operations (next_attempt_at)
      WHERE next_attempt_at IS NOT NULL AND deleted_at IS NULL AND sent_at IS NULL
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE answer_feedback_operations
        DROP COLUMN event_context, DROP COLUMN event_uuid, DROP COLUMN attempt_count,
        DROP COLUMN next_attempt_at, DROP COLUMN sent_at, DROP COLUMN last_status
    `);
  }
}
