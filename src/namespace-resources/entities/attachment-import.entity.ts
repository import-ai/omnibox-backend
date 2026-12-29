import { Base } from 'omniboxd/common/base.entity';
import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity('attachment_imports')
export class AttachmentImport extends Base {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column('uuid')
  userId: string;

  @Column('uuid')
  operationId: string;

  @Column()
  namespaceId: string;

  @Column()
  resourceId: string;

  @Column()
  sourceNamespaceId: string;

  @Column()
  sourceResourceId: string;

  @Column()
  sourceAttachmentId: string;

  @Column()
  targetAttachmentId: string;

  @Column('bigint')
  byteSize: string;

  @Column('timestamptz')
  expiresAt: Date;

  @Column('varchar', { nullable: true })
  savedDigest: string | null;

  @Column('varchar', { nullable: true })
  createdResourceId: string | null;
}
