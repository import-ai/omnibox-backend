import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddShareResourceId1798083496823 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "files" ADD COLUMN "share_resource_id" varchar',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "files" DROP COLUMN "share_resource_id"',
    );
  }
}
