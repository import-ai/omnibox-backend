import { Base } from 'omniboxd/common/base.entity';
import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity('files')
export class File extends Base {
  @PrimaryGeneratedColumn()
  id: string;

  @Column()
  namespaceId: string;

  @Column()
  userId: string;

  @Column()
  name: string;

  @Column()
  mimetype: string;

  @Column('bigint', { nullable: true })
  size: string | null;

  // A shared upload keeps its first result across moves, renames and deletion.
  @Column('varchar', { nullable: true, select: false })
  shareResourceId?: string | null;
}
