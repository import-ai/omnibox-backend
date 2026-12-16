import { Controller, Get, Header } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFileSync } from 'fs';
import { Public } from 'omniboxd/auth/decorators/public.auth.decorator';
import { SkipOpenAPIQuota } from 'omniboxd/open-api/open-api-quota.decorator';
import { join } from 'path';

const OPEN_API_BASE_URL_PLACEHOLDER = '${OBB_OPEN_API_BASE_URL}';
const BASE_URL_PLACEHOLDER = '${OBB_BASE_URL}';
const DEFAULT_OPEN_API_BASE_URL = '/open/api';
const DEFAULT_BASE_URL = 'https://www.omnibox.pro';

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function readTemplate(name: string): string {
  return readFileSync(join(__dirname, 'templates', name), 'utf8');
}

@SkipOpenAPIQuota()
@Controller('open/api/v1')
export class OpenSkillController {
  private readonly renderedSkill: string;
  private readonly renderedInstall: string;

  constructor(private readonly configService: ConfigService) {
    const configuredApiUrl = trimTrailingSlash(
      this.configService.get<string>(
        'OBB_OPEN_API_BASE_URL',
        DEFAULT_OPEN_API_BASE_URL,
      ),
    );
    const baseUrl = trimTrailingSlash(
      this.configService.get<string>('OBB_BASE_URL', DEFAULT_BASE_URL),
    );

    const openApiBaseUrl = configuredApiUrl.startsWith('/')
      ? baseUrl + configuredApiUrl
      : configuredApiUrl;

    this.renderedSkill = readTemplate('SKILL.md').replaceAll(
      OPEN_API_BASE_URL_PLACEHOLDER,
      openApiBaseUrl,
    );
    this.renderedInstall = readTemplate('install.md')
      .replaceAll(BASE_URL_PLACEHOLDER, baseUrl)
      .replaceAll(OPEN_API_BASE_URL_PLACEHOLDER, openApiBaseUrl);
  }

  @Get('install.md')
  @Public()
  @Header('Content-Type', 'text/markdown; charset=utf-8')
  @Header('Cache-Control', 'no-cache')
  install(): string {
    return this.renderedInstall;
  }

  @Get('SKILL.md')
  @Public()
  @Header('Content-Type', 'text/markdown; charset=utf-8')
  @Header('Cache-Control', 'no-cache')
  getSkill(): string {
    return this.renderedSkill;
  }
}
