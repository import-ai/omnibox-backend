import { Expose, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsObject,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

export class ImageSourceDto {
  @Expose({ name: 'source_namespace_id' })
  @Matches(/^[a-zA-Z0-9_-]{1,64}$/)
  sourceNamespaceId: string;

  @Expose({ name: 'source_resource_id' })
  @Matches(/^[a-zA-Z0-9_-]{1,64}$/)
  sourceResourceId: string;

  @Expose({ name: 'attachment_id' })
  @Matches(/^[a-zA-Z0-9_-]{1,128}(?:\.[a-zA-Z0-9]{1,10})?$/)
  attachmentId: string;
}

export class PrepareAttachmentImportsRequestDto {
  @Expose({ name: 'operation_id' })
  @IsUUID()
  operationId: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(64)
  @IsObject({ each: true })
  @Type(() => ImageSourceDto)
  @ValidateNested({ each: true })
  sources: ImageSourceDto[];
}

export class CreateWithImagesRequestDto {
  @Expose({ name: 'operation_id' })
  @IsUUID()
  operationId: string;

  @Expose({ name: 'attachment_import_ids' })
  @ArrayUnique()
  @ArrayMinSize(1)
  @ArrayMaxSize(64)
  @IsArray()
  @IsUUID(undefined, { each: true })
  attachmentImportIds: string[];

  @IsString()
  @MaxLength(128)
  name: string;

  @IsString()
  content: string;
}
