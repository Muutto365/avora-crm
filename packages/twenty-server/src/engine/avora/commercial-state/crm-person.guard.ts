import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';

import { type Request } from 'express';
import { isDefined } from 'twenty-shared/utils';
import { Repository } from 'typeorm';

import { AvoraIdentityBindingEntity } from 'src/engine/avora/identity/avora-identity-binding.entity';
import { AuthException } from 'src/engine/core-modules/auth/auth.exception';
import { AccessTokenService } from 'src/engine/core-modules/auth/token/services/access-token.service';
import { getAuthExceptionRestStatus } from 'src/engine/core-modules/auth/utils/get-auth-exception-rest-status.util';
import { WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';

export type CrmPerson = {
  workspaceId: string;
  tenantId: string | null;
  userWorkspaceId: string;
  // Who they are at the identity provider, which is how the other services
  // name them.
  subject: string;
};

export type CrmPersonRequest = Request & { crmPerson?: CrmPerson };

// Signed-in people only, through the same verification as every other request.
// An API key or an installed app is nobody, and cannot take a customer on.
@Injectable()
export class CrmPersonGuard implements CanActivate {
  private readonly logger = new Logger(CrmPersonGuard.name);

  constructor(
    private readonly accessTokenService: AccessTokenService,
    @InjectRepository(AvoraIdentityBindingEntity)
    private readonly bindingRepository: Repository<AvoraIdentityBindingEntity>,
    @InjectRepository(WorkspaceEntity)
    private readonly workspaceRepository: Repository<WorkspaceEntity>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<CrmPersonRequest>();
    const { user, userWorkspaceId, workspace } = await this.authenticate(request);

    if (!isDefined(user) || !isDefined(userWorkspaceId) || !isDefined(workspace)) {
      throw new ForbiddenException('not_a_person');
    }

    const binding = await this.bindingRepository.findOne({ where: { userId: user.id } });

    if (!isDefined(binding)) {
      throw new ForbiddenException('not_a_person');
    }

    // The workspace of the request comes from a cache, which leaves it out.
    const stored = await this.workspaceRepository.findOne({
      select: { id: true, tenantId: true },
      where: { id: workspace.id },
    });

    request.crmPerson = {
      workspaceId: workspace.id,
      tenantId: stored?.tenantId ?? null,
      userWorkspaceId,
      subject: binding.subject,
    };

    return true;
  }

  private async authenticate(request: Request) {
    try {
      return await this.accessTokenService.validateTokenByRequest(request);
    } catch (error) {
      const status = error instanceof AuthException ? getAuthExceptionRestStatus(error) : 500;

      this.logger.warn(`Call refused: ${error instanceof Error ? `${error.name}: ${error.message}` : 'error'}`);

      if (status === 403) {
        throw new ForbiddenException();
      }

      // An outage is not a bad token: a client would sign the person out.
      throw status >= 500 ? new ServiceUnavailableException() : new UnauthorizedException();
    }
  }
}
