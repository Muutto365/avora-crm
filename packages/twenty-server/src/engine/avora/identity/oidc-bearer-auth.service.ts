import { Inject, Injectable, Logger } from '@nestjs/common';

import { type Request } from 'express';

import { type OidcBearerConfig } from 'src/engine/avora/identity/oidc-bearer.config';
import { OidcPersonResolverService } from 'src/engine/avora/identity/oidc-person-resolver.service';
import {
  OidcTokenVerifier,
  peekIssuer,
} from 'src/engine/avora/identity/oidc-token-verifier';
import {
  AuthException,
  AuthExceptionCode,
} from 'src/engine/core-modules/auth/auth.exception';
import { type AccessTokenJwtPayload } from 'src/engine/core-modules/auth/types/access-token-jwt-payload.type';

export const OIDC_BEARER_CONFIG = Symbol('OIDC_BEARER_CONFIG');

// Which path a bearer token takes. A token takes exactly one: one that
// fails on its path is refused, never retried on another.
export type BearerRoute = 'oidc' | 'upstream' | 'refuse';

@Injectable()
export class OidcBearerAuthService {
  private readonly logger = new Logger(OidcBearerAuthService.name);
  private readonly verifier: OidcTokenVerifier;

  constructor(
    @Inject(OIDC_BEARER_CONFIG) config: OidcBearerConfig,
    private readonly personResolver: OidcPersonResolverService,
  ) {
    this.verifier = new OidcTokenVerifier(config);
  }

  // A bound issuer takes the OIDC path. Upstream's own tokens carry no
  // issuer, or SERVER_URL; any other issuer is refused.
  route(token: string, serverUrl: string | undefined): BearerRoute {
    const issuer = peekIssuer(token);

    if (issuer === undefined) {
      return 'upstream';
    }

    if (this.verifier.isBoundIssuer(issuer)) {
      return 'oidc';
    }

    const normalise = (url: string) => url.replace(/\/+$/, '');

    return serverUrl !== undefined && normalise(issuer) === normalise(serverUrl)
      ? 'upstream'
      : 'refuse';
  }

  async authenticate(
    token: string,
    request: Request,
  ): Promise<AccessTokenJwtPayload> {
    const result = await this.verifier.verify(token);

    if (!result.ok) {
      // The reason names the failed check, never a claim value; the caller
      // gets one undifferentiated answer.
      this.logger.log(`Bearer token refused: ${result.reason}`);

      throw new AuthException('Token invalid.', AuthExceptionCode.UNAUTHENTICATED);
    }

    const selectedTenant = request.headers['x-tenant-id'];

    if (
      selectedTenant !== undefined &&
      (typeof selectedTenant !== 'string' ||
        selectedTenant.trim().toLowerCase() !== result.person.tenantId)
    ) {
      throw new AuthException(
        'The selected tenant is not the token holder\'s tenant',
        AuthExceptionCode.FORBIDDEN_EXCEPTION,
      );
    }

    return this.personResolver.resolve(result.person);
  }
}
