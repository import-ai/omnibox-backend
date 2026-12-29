export interface WebSocialLoginResponseDto {
  id: string;
  access_token: string;
  is_new_user: boolean;
  isBinding?: boolean;
  redirectUrl?: string;
}
