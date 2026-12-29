import { MigrationInterface, QueryRunner, Table } from 'typeorm';

import { BaseColumns } from './base-columns';

export class AddAnswerFeedback1798525690855 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.createTable(
      new Table({
        name: 'answer_feedback_operations',
        columns: [
          { name: 'user_id', type: 'uuid', isPrimary: true },
          { name: 'operation_id', type: 'uuid', isPrimary: true },
          { name: 'message_id', type: 'uuid' },
          { name: 'revision', type: 'integer' },
          { name: 'previous_state', type: 'varchar' },
          { name: 'state', type: 'varchar' },
          ...BaseColumns(),
        ],
        foreignKeys: [
          {
            columnNames: ['user_id'],
            referencedTableName: 'users',
            referencedColumnNames: ['id'],
            onDelete: 'CASCADE',
          },
          {
            columnNames: ['message_id'],
            referencedTableName: 'messages',
            referencedColumnNames: ['id'],
            onDelete: 'CASCADE',
          },
        ],
        uniques: [
          {
            name: 'answer_feedback_revision',
            columnNames: ['message_id', 'user_id', 'revision'],
          },
        ],
        checks: [
          {
            name: 'answer_feedback_valid_states',
            expression:
              "state IN ('like','dislike','none') AND previous_state IN ('like','dislike','none')",
          },
        ],
      }),
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.dropTable('answer_feedback_operations');
  }
}
