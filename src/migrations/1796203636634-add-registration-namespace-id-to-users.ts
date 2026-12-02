import { MigrationInterface, QueryRunner, TableColumn } from 'typeorm';

/**
 * The personal namespace a sign-up created for the user, so a later
 * onboarding flow can verify a claimed space ID against the registration
 * instead of inferring it from timestamps. Existing users stay null.
 */
export class AddRegistrationNamespaceIdToUsers1796203636634 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.addColumn(
      'users',
      new TableColumn({
        name: 'registration_namespace_id',
        type: 'varchar',
        isNullable: true,
      }),
    );
  }

  public down(): Promise<void> {
    throw new Error('Not supported.');
  }
}
