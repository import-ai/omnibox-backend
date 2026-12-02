import { Body, Controller, Param, Post, UseGuards } from '@nestjs/common';
import { ApplicationsService } from 'omniboxd/applications/applications.service';
import { Public } from 'omniboxd/auth';

import { InternalTokenGuard } from './internal-token.guard';

@Controller('internal/api/v1/applications')
export class InternalApplicationsController {
  constructor(private readonly applicationsService: ApplicationsService) {}

  @Public()
  @UseGuards(InternalTokenGuard)
  @Post(':appId/callback')
  async callback(
    @Param('appId') appId: string,
    @Body() data: Record<string, any>,
  ): Promise<any> {
    return await this.applicationsService.callback(appId, data);
  }
}
