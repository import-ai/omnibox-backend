import { IsString } from 'class-validator';
import { i18nValidationMessage } from 'nestjs-i18n';

export type H5RegistrationPage = 'login_page' | 'register_page';

export interface H5Invite {
  code: string;
  source: 'manual' | 'link' | 'qr_code';
  result?: { requires_phone_binding: boolean } | null;
}

export class WechatCheckResponseDto {
  @IsString({ message: i18nValidationMessage('validation.errors.isString') })
  status: 'pending' | 'success' | 'expired';

  user?: {
    id: string;
    access_token: string;
    is_new_user?: boolean;
    registration_reported?: boolean;
    invite?: H5Invite;
  };
}
