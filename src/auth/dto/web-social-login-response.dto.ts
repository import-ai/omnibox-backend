export interface WebSocialLoginResponseDto {
  id: string;
  access_token: string;
  is_new_user: boolean;
  registration_recovery_id?: string;
  isBinding?: boolean;
  redirectUrl?: string;
}
