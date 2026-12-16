import { createHash, randomBytes } from 'node:crypto';

import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpException,
  HttpStatus,
  Logger,
  OnModuleDestroy,
  Post,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  ValidateNested,
} from 'class-validator';
import { Request } from 'express';
import Redis from 'ioredis';
import { Public } from 'omniboxd/auth/decorators/public.auth.decorator';
import { UserId } from 'omniboxd/decorators/user-id.decorator';
import { OtpThrottlerGuard } from 'omniboxd/rate-limit/otp-throttler.guard';

import { APIKeyAttrs, APIKeyPermission } from './api-key.entity';
import { APIKeyService } from './api-key.service';

const HEX_64 = /^[a-f0-9]{64}$/;
const SESSION_TTL_SECONDS = 600;
const START_RATE_LIMIT_MAX = 20;
const START_RATE_LIMIT_WINDOW_SECONDS = 60;

const RATE_LIMIT_SCRIPT = `
local n = redis.call('incr', KEYS[1])
if n == 1 then redis.call('expire', KEYS[1], tonumber(ARGV[1])) end
return n`;

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

const TRANSITION_SCRIPT = `
if redis.call('hget', KEYS[1], 'status') ~= ARGV[1] then return 0 end
redis.call('hset', KEYS[1], 'status', ARGV[2])
if ARGV[3] and ARGV[3] ~= '' then redis.call('hset', KEYS[1], 'key_id', ARGV[3]) end
return 1`;

const POLL_CHECK_SCRIPT = `
local state = redis.call('hget', KEYS[1], 'status')
if not state then return {'expired'} end
if redis.call('hget', KEYS[1], 'proof') ~= ARGV[1] then return {'invalid'} end
if state == 'issuing' then return {'pending'} end
if state ~= 'approved' then return {state} end
return {'approved', redis.call('hget', KEYS[1], 'key_id') or ''}`;

const CONSUME_SCRIPT = `
if redis.call('hget', KEYS[1], 'status') ~= 'approved' then return 0 end
if redis.call('hget', KEYS[1], 'proof') ~= ARGV[1] then return 0 end
redis.call('hdel', KEYS[1], 'key_id')
redis.call('hset', KEYS[1], 'status', 'consumed')
return 1`;

export class AgentSessionInfoDto {
  @IsString()
  @Matches(HEX_64)
  auth_code: string;
}

class AgentSessionAttrsDto {
  @IsString()
  root_resource_id: string;

  @IsIn(['resource', 'personal_and_team'])
  resource_scope: 'resource' | 'personal_and_team';

  @IsArray()
  permissions: APIKeyPermission[];

  @IsOptional()
  @IsString()
  note?: string;
}

export class AgentSessionDecideDto {
  @IsString()
  @Matches(HEX_64)
  auth_code: string;

  @IsBoolean()
  approve: boolean;

  @IsOptional()
  @IsString()
  namespace_id?: string;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => AgentSessionAttrsDto)
  attrs?: AgentSessionAttrsDto;
}

export class AgentSessionPollDto {
  @IsString()
  @Matches(HEX_64)
  session_id: string;

  @IsString()
  @Matches(HEX_64)
  poll_token: string;
}

@Controller('api/v1/agent-session')
export class AgentSessionController implements OnModuleDestroy {
  private readonly logger = new Logger(AgentSessionController.name);
  private client?: Redis;

  constructor(
    private readonly config: ConfigService,
    private readonly keys: APIKeyService,
  ) {}

  private get redis(): Redis {
    if (this.client) return this.client;
    const url = this.config.get<string>('OBB_REDIS_URL');
    if (!url) throw new ServiceUnavailableException();
    const client = new Redis(url, {
      maxRetriesPerRequest: 1,
      autoResendUnfulfilledCommands: false,
    });
    // Prevent unhandled EventEmitter errors from crashing the process on transient disconnects.
    client.on('error', (err) => this.logger.debug(err.message));
    this.client = client;
    return client;
  }

  onModuleDestroy() {
    this.client?.disconnect();
  }

  private sessionKey(authCode: string): string {
    return 'agent-session:' + sha256(authCode);
  }

  @Public()
  @Post('start')
  @Header('Cache-Control', 'no-store')
  async start(@Req() request: Request) {
    const ip = OtpThrottlerGuard.resolveClientIp(request) || 'unknown';
    const hits = (await this.redis.eval(
      RATE_LIMIT_SCRIPT,
      1,
      'agent-session:rl:' + ip,
      String(START_RATE_LIMIT_WINDOW_SECONDS),
    )) as number;
    if (hits > START_RATE_LIMIT_MAX) {
      throw new HttpException(
        'Too many requests',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const authCode = randomBytes(32).toString('hex');
    const pollToken = randomBytes(32).toString('hex');
    const sessionId = sha256(authCode);
    const confirmCode = randomBytes(4)
      .toString('hex')
      .toUpperCase()
      .replace(/^(.{4})/, '$1-');

    const result = await this.redis
      .multi()
      .hset('agent-session:' + sessionId, {
        status: 'pending',
        proof: sha256(pollToken),
        code: confirmCode,
      })
      .expire('agent-session:' + sessionId, SESSION_TTL_SECONDS)
      .exec();
    if (!result || result.some(([err]) => err)) {
      throw new ServiceUnavailableException();
    }

    return {
      login_url: '/agent/authorize?auth_code=' + authCode,
      confirm_code: confirmCode,
      poll_url: '/api/v1/agent-session/poll',
      session_id: sessionId,
      poll_token: pollToken,
      expires_in: SESSION_TTL_SECONDS,
    };
  }

  @Public()
  @Post('start/text')
  @Header('Cache-Control', 'no-store')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  async startText(@Req() request: Request) {
    const { login_url, confirm_code, session_id, poll_token } =
      await this.start(request);
    // Keep the opaque request body separate from the two user-visible lines.
    return (
      [
        login_url,
        confirm_code,
        JSON.stringify({ session_id, poll_token }),
      ].join('\n') + '\n'
    );
  }

  @Public()
  @Post('poll/env')
  @Header('Cache-Control', 'no-store')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  async takeEnv(@Body() body: AgentSessionPollDto) {
    const result = await this.take(body);
    return 'api_key' in result
      ? 'OMNIBOX_OPEN_API_KEY=' + result.api_key + '\n'
      : result.status + '\n';
  }

  @Post('info')
  @Header('Cache-Control', 'no-store')
  async info(@Body() body: AgentSessionInfoDto) {
    const [status, code] = await this.redis.hmget(
      this.sessionKey(body.auth_code),
      'status',
      'code',
    );
    return { status: status || 'expired', confirm_code: code };
  }

  @Post('decide')
  @Header('Cache-Control', 'no-store')
  async decide(@UserId() uid: string, @Body() body: AgentSessionDecideDto) {
    if (!uid) throw new ForbiddenException();
    const key = this.sessionKey(body.auth_code);
    const redis = this.redis;

    if (!body.approve) {
      await redis.eval(TRANSITION_SCRIPT, 1, key, 'pending', 'denied');
      return this.info({ auth_code: body.auth_code });
    }

    const { namespace_id: namespaceId, attrs } = body;
    if (
      !namespaceId ||
      !attrs?.root_resource_id ||
      !attrs.permissions?.length
    ) {
      throw new BadRequestException();
    }

    const claimed = await redis.eval(
      TRANSITION_SCRIPT,
      1,
      key,
      'pending',
      'issuing',
    );
    if (!claimed) {
      const current = await this.info({ auth_code: body.auth_code });
      return { status: current.status === 'expired' ? 'expired' : 'processed' };
    }

    let issued: { id: string } | undefined;
    try {
      const apiKeyAttrs: APIKeyAttrs = {
        note: attrs.note,
        permissions: attrs.permissions,
        resource_scope: attrs.resource_scope,
        root_resource_id: attrs.root_resource_id,
      };
      issued = await this.keys.create({
        user_id: uid,
        namespace_id: namespaceId,
        attrs: apiKeyAttrs,
      });
      const stored = await redis.eval(
        TRANSITION_SCRIPT,
        1,
        key,
        'issuing',
        'approved',
        issued.id,
      );
      if (!stored) throw new BadRequestException();
      return { status: 'approved' };
    } catch (err) {
      try {
        if (issued) await this.keys.delete(issued.id);
      } finally {
        await redis.eval(TRANSITION_SCRIPT, 1, key, 'issuing', 'pending');
      }
      throw err;
    }
  }

  @Public()
  @Post('poll')
  @Header('Cache-Control', 'no-store')
  async take(@Body() body: AgentSessionPollDto) {
    const key = 'agent-session:' + body.session_id;
    const proofHash = sha256(body.poll_token);
    const [status, keyId] = (await this.redis.eval(
      POLL_CHECK_SCRIPT,
      1,
      key,
      proofHash,
    )) as string[];

    if (status === 'invalid') throw new ForbiddenException();
    if (status !== 'approved' || !keyId) return { status };

    // Read the key before consuming so transient DB errors do not orphan it.
    const { value } = await this.keys.findOne(keyId);
    const consumed = await this.redis.eval(CONSUME_SCRIPT, 1, key, proofHash);
    if (!consumed) return { status: 'consumed' };
    return { status: 'approved', api_key: value };
  }
}
