import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Patch,
  UseInterceptors,
} from '@nestjs/common';
import { CookieAuth } from 'omniboxd/auth/decorators';
import { UserId } from 'omniboxd/decorators/user-id.decorator';
import {
  ValidatedShare,
  ValidateShare,
} from 'omniboxd/decorators/validate-share.decorator';
import { ValidateShareInterceptor } from 'omniboxd/interceptor/validate-share.interceptor';
import { Share } from 'omniboxd/shares/entities/share.entity';

import { UpdateShareInfoReqDto } from './dto/update-share-info-req.dto';
import { SharesService } from './shares.service';

@Controller('api/v1/namespaces/:namespaceId/resources/:resourceId/share')
export class ResourceSharesController {
  constructor(private readonly sharesService: SharesService) {}

  @Get()
  async getShareInfo(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
  ) {
    return await this.sharesService.getShareInfo(
      userId,
      namespaceId,
      resourceId,
    );
  }

  @Patch()
  async updateShareInfo(
    @UserId() userId: string,
    @Param('namespaceId') namespaceId: string,
    @Param('resourceId') resourceId: string,
    @Body() updateReq: UpdateShareInfoReqDto,
  ) {
    return await this.sharesService.updateShareInfo(
      userId,
      namespaceId,
      resourceId,
      updateReq,
    );
  }
}

@Controller('api/v1/shares/:shareId')
@UseInterceptors(ValidateShareInterceptor)
export class PublicSharesController {
  constructor(private readonly sharesService: SharesService) {}

  @CookieAuth({ onAuthFail: 'continue' })
  @ValidateShare()
  @Get()
  async getShareInfo(
    @ValidatedShare() share: Share,
    @Headers('x-timezone') timeZone?: string,
  ) {
    return await this.sharesService.getPublicShareInfo(share, timeZone);
  }
}
