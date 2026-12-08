import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';

import { createHash, timingSafeEqual } from 'crypto';
import { readFileSync } from 'fs';

import { type Request } from 'express';

const MINIMUM_TOKEN_LENGTH = 32;

const digest = (value: string) => createHash('sha256').update(value).digest();

// The expected token is read from a file (a mounted secret) on every call,
// so a rotated secret applies without a restart. A missing, unreadable or
// short file refuses every call rather than opening the endpoint.
export const readProvisioningToken = (
  path: string | undefined,
): string | undefined => {
  if (path === undefined || path.trim() === '') {
    return undefined;
  }

  try {
    const token = readFileSync(path, 'utf8').trim();

    return token.length >= MINIMUM_TOKEN_LENGTH ? token : undefined;
  } catch {
    return undefined;
  }
};

// Both sides are hashed first, so the comparison is constant-time even when
// the lengths differ.
export const isProvisioningTokenValid = (
  presented: string | undefined,
  expected: string | undefined,
): boolean =>
  presented !== undefined &&
  expected !== undefined &&
  timingSafeEqual(digest(presented), digest(expected));

@Injectable()
export class ProvisioningTokenGuard implements CanActivate {
  private readonly logger = new Logger(ProvisioningTokenGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const header = request.headers.authorization;
    const presented =
      typeof header === 'string' && header.startsWith('Bearer ')
        ? header.slice('Bearer '.length).trim()
        : undefined;

    const expected = readProvisioningToken(
      process.env.AVORA_PROVISIONING_TOKEN_FILE,
    );

    if (expected === undefined) {
      this.logger.error(
        'Provisioning refused: AVORA_PROVISIONING_TOKEN_FILE is unset, unreadable or too short',
      );
    }

    if (!isProvisioningTokenValid(presented, expected)) {
      throw new UnauthorizedException();
    }

    return true;
  }
}
