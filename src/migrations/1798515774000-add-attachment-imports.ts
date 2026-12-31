import { MigrationInterface, QueryRunner, Table } from 'typeorm';

import { BaseColumns } from './base-columns';

export class AddAttachmentImports1798515774000 implements MigrationInterface {
  async up(queryRunner: QueryRunner) {
    await queryRunner.createTable(
      new Table({
        name: 'attachment_imports',
        columns: [
          {
            name: 'id',
            type: 'uuid',
            isPrimary: true,
            default: 'gen_random_uuid()',
          },
          { name: 'user_id', type: 'uuid' },
          { name: 'operation_id', type: 'uuid' },
          ...[
            'namespace_id',
            'resource_id',
            'source_namespace_id',
            'source_resource_id',
            'source_attachment_id',
            'target_attachment_id',
          ].map((name) => ({ name, type: 'varchar' })),
          { name: 'byte_size', type: 'bigint' },
          { name: 'expires_at', type: 'timestamptz' },
          { name: 'saved_digest', type: 'varchar', isNullable: true },
          { name: 'created_resource_id', type: 'varchar', isNullable: true },
          ...BaseColumns(),
        ],
        indices: [
          {
            columnNames: [
              'namespace_id',
              'resource_id',
              'user_id',
              'operation_id',
              'source_namespace_id',
              'source_resource_id',
              'source_attachment_id',
            ],
            isUnique: true,
          },
          {
            columnNames: [
              'namespace_id',
              'resource_id',
              'source_namespace_id',
              'source_resource_id',
              'source_attachment_id',
            ],
          },
          { columnNames: ['expires_at'], where: 'saved_digest IS NULL' },
          { columnNames: ['target_attachment_id'] },
        ],
      }),
    );
  }

  async down(queryRunner: QueryRunner) {
    await queryRunner.dropTable('attachment_imports');
  }
}
