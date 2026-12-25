import { MigrationInterface, QueryRunner } from 'typeorm';
export class ResourceParseIndex1798100000000 implements MigrationInterface {
  transaction = false;
  async up(runner: QueryRunner) {
    await runner.query(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tasks_namespace_resource_created ON tasks (namespace_id, resource_id, created_at DESC) WHERE deleted_at IS NULL AND resource_id IS NOT NULL',
    );
  }
  async down(runner: QueryRunner) {
    await runner.query(
      'DROP INDEX CONCURRENTLY IF EXISTS idx_tasks_namespace_resource_created',
    );
  }
}
