import { Base } from 'omniboxd/common/base.entity';
import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity('users')
export class User extends Base {
  @PrimaryGeneratedColumn()
  id: string;

  @Column()
  username: string;

  @Column('varchar', { nullable: true })
  email: string | null;

  @Column()
  password: string;

  /** The personal namespace a sign-up created for this user. */
  @Column({ type: 'varchar', nullable: true })
  registrationNamespaceId: string | null;
}
