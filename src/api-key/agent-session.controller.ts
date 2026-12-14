import { createHash, randomBytes } from 'node:crypto';

import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpException,
  OnModuleDestroy,
  Post,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import Redis from 'ioredis';
import { Public } from 'omniboxd/auth/decorators/public.auth.decorator';
import { UserId } from 'omniboxd/decorators/user-id.decorator';
import { OtpThrottlerGuard } from 'omniboxd/rate-limit/otp-throttler.guard';

import { APIKeyAttrs } from './api-key.entity';
import { APIKeyService } from './api-key.service';

const token = () => randomBytes(32).toString('hex');
function hash(s: string) {
  if (typeof s !== 'string' || !/^[a-f0-9]{64}$/.test(s))
    throw new BadRequestException();
  return createHash('sha256').update(s).digest('hex');
}
const transition = `
if redis.call('hget',KEYS[1],'status') ~= ARGV[1] then return 0 end
redis.call('hset',KEYS[1],'status',ARGV[2])
if ARGV[3] then redis.call('hset',KEYS[1],'key_id',ARGV[3]) end
return 1`;
const poll = `
local state=redis.call('hget',KEYS[1],'status')
if not state then return {'expired'} end
if redis.call('hget',KEYS[1],'proof')~=ARGV[1] then return {'invalid'} end
if state=='pending' and redis.call('hincrby',KEYS[1],'attempts',1)>120 then
 redis.call('hset',KEYS[1],'status','expired')
 return {'expired'}
end
if state=='issuing' then return {'pending'} end
if state~='approved' then return {state} end
local value=redis.call('hget',KEYS[1],'key_id')
redis.call('hdel',KEYS[1],'key_id')
redis.call('hset',KEYS[1],'status','consumed')
return {'approved',value}`;

@Controller('api/v1/agent-session')
export class AgentSessionController implements OnModuleDestroy {
  private client?: Redis;
  constructor(
    private readonly config: ConfigService,
    private readonly keys: APIKeyService,
  ) {}
  private get redis() {
    const url = this.config.get<string>('OBB_REDIS_URL');
    if (!url) throw new ServiceUnavailableException();
    return (this.client ??= new Redis(url, {
      maxRetriesPerRequest: 1,
      autoResendUnfulfilledCommands: false,
    }));
  }
  onModuleDestroy() {
    this.client?.disconnect();
  }
  private key(code: string) {
    return 'agent-session:' + hash(code);
  }
  @Public()
  @Post('start')
  @Header('Cache-Control', 'no-store')
  async start(@Req() request: Request) {
    const ip = OtpThrottlerGuard.resolveClientIp(request) || 'unknown';
    const r = this.redis;
    const count = (await r.eval(
      "local n=redis.call('incr',KEYS[1]); if n==1 then redis.call('expire',KEYS[1],60) end; return n",
      1,
      'agent-start:' + ip,
    )) as number;
    if (count > 20) throw new HttpException('Too many requests', 429);
    const auth = token(),
      secret = token(),
      id = hash(auth),
      code = randomBytes(4)
        .toString('hex')
        .toUpperCase()
        .replace(/^(.{4})/, '$1-');
    const result = await r
      .multi()
      .hset(this.key(auth), { status: 'pending', proof: hash(secret), code })
      .expire(this.key(auth), 600)
      .exec();
    if (!result || result.some(([err]) => err))
      throw new ServiceUnavailableException();
    return {
      login_url: '/agent/authorize?auth_code=' + auth,
      confirm_code: code,
      poll_url: '/api/v1/agent-session/poll',
      session_id: id,
      poll_token: secret,
      expires_in: 600,
      interval: 3,
    };
  }
  @Post('info')
  @Header('Cache-Control', 'no-store')
  async info(@Body('auth_code') auth: string) {
    const [status, code] = await this.redis.hmget(
      this.key(auth),
      'status',
      'code',
    );
    return { status: status || 'expired', confirm_code: code };
  }
  @Post('decide')
  @Header('Cache-Control', 'no-store')
  async decide(
    @UserId() uid: string,
    @Body()
    body: {
      auth_code: string;
      approve: boolean;
      namespace_id: string;
      attrs: APIKeyAttrs;
    },
  ) {
    if (!uid) throw new ForbiddenException();
    const key = this.key(body.auth_code),
      r = this.redis;
    if (typeof body.approve !== 'boolean') throw new BadRequestException();
    if (!body.approve) {
      await r.eval(transition, 1, key, 'pending', 'denied');
      return this.info(body.auth_code);
    }
    const attrs = body.attrs;
    if (
      typeof body.namespace_id !== 'string' ||
      !body.namespace_id ||
      typeof attrs?.root_resource_id !== 'string' ||
      !attrs?.root_resource_id ||
      !attrs.permissions?.length ||
      !['resource', 'personal_and_team'].includes(attrs.resource_scope ?? '')
    )
      throw new BadRequestException();
    if (!(await r.eval(transition, 1, key, 'pending', 'issuing')))
      return {
        status:
          (await this.info(body.auth_code)).status === 'expired'
            ? 'expired'
            : 'processed',
      };
    let issued;
    try {
      issued = await this.keys.create({
        user_id: uid,
        namespace_id: body.namespace_id,
        attrs: {
          note: attrs.note,
          permissions: attrs.permissions,
          resource_scope: attrs.resource_scope,
          root_resource_id: attrs.root_resource_id,
        },
      });
      if (!(await r.eval(transition, 1, key, 'issuing', 'approved', issued.id)))
        throw new BadRequestException();
      return { status: 'approved' };
    } catch (e) {
      if (issued) await this.keys.delete(issued.id);
      await r.eval(transition, 1, key, 'issuing', 'pending');
      throw e;
    }
  }
  @Public()
  @Post('poll')
  @Header('Cache-Control', 'no-store')
  async take(
    @Body('session_id') id: string,
    @Body('poll_token') proof: string,
  ) {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))
      throw new BadRequestException();
    const [status, keyId] = (await this.redis.eval(
      poll,
      1,
      'agent-session:' + id,
      hash(proof),
    )) as string[];
    if (status === 'invalid') throw new ForbiddenException();
    if (!keyId) return { status };
    const { value } = await this.keys.findOne(keyId);
    return { status, api_key: value };
  }
}
