import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { Request } from 'express';
import { Transaction } from 'omniboxd/utils/transaction-utils';

export function parseRegistrationInviteCode(
  value: unknown,
): string | undefined {
  return typeof value === 'string' && /^[0-9]{6}$/.test(value)
    ? value
    : undefined;
}

export const RegistrationInviteCode = createParamDecorator(
  (_: unknown, context: ExecutionContext) => {
    const request = context.switchToHttp().getRequest<Request>();
    return parseRegistrationInviteCode(
      request.headers['x-registration-invite-code'],
    );
  },
);

export async function setRegistrationInviteCode(
  tx: Transaction,
  code?: string,
) {
  if (parseRegistrationInviteCode(code)) {
    await tx.entityManager.query(
      "SELECT set_config('omnibox.registration_invite_code', $1, true)",
      [code],
    );
  }
}
