import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';

import { createHash } from 'crypto';

import { isDefined } from 'twenty-shared/utils';
import { WorkspaceActivationStatus } from 'twenty-shared/workspace';
import { type DataSource, type QueryRunner, Repository } from 'typeorm';
import { v4 } from 'uuid';

import { CoreEntityCacheService } from 'src/engine/core-entity-cache/services/core-entity-cache.service';
import { ApplicationService } from 'src/engine/core-modules/application/application.service';
import { UserWorkspaceService } from 'src/engine/core-modules/user-workspace/user-workspace.service';
import { UserWorkspaceEntity } from 'src/engine/core-modules/user-workspace/user-workspace.entity';
import { UserEntity } from 'src/engine/core-modules/user/user.entity';
import { fromUserEntityToFlat } from 'src/engine/core-modules/user/utils/from-user-entity-to-flat.util';
import { WorkspaceService } from 'src/engine/core-modules/workspace/services/workspace.service';
import { WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';
import { WorkspaceCacheService } from 'src/engine/workspace-cache/services/workspace-cache.service';

// Activating a workspace needs a user: upstream gives the activating user
// the Admin role and a workspace member. Provisioning activates as this one
// instance-wide account. It is disabled, has no password and no identity
// binding, so nothing can sign in as it; it stays an admin so that people's
// roles, which the identity provider decides, can always be lowered.
export const PROVISIONING_USER_EMAIL = 'provisioning@users.invalid';

export type ProvisionedTenant = {
  tenantId: string;
  workspaceId: string;
  status: WorkspaceActivationStatus;
  created: boolean;
};

// Subdomains are unused here (no web client) but unique and at most 30
// characters upstream, so a tenant id does not fit; a digest of it does.
const subdomainFor = (tenantId: string) =>
  `t${createHash('sha256').update(tenantId).digest('hex').slice(0, 29)}`;

@Injectable()
export class AvoraProvisioningService {
  private readonly logger = new Logger(AvoraProvisioningService.name);

  constructor(
    @InjectRepository(WorkspaceEntity)
    private readonly workspaceRepository: Repository<WorkspaceEntity>,
    @InjectRepository(UserEntity)
    private readonly userRepository: Repository<UserEntity>,
    @InjectRepository(UserWorkspaceEntity)
    private readonly userWorkspaceRepository: Repository<UserWorkspaceEntity>,
    @InjectDataSource()
    private readonly coreDataSource: DataSource,
    private readonly applicationService: ApplicationService,
    private readonly userWorkspaceService: UserWorkspaceService,
    private readonly workspaceService: WorkspaceService,
    private readonly workspaceCacheService: WorkspaceCacheService,
    private readonly coreEntityCacheService: CoreEntityCacheService,
  ) {}

  // Idempotent: the tenant id is the key. A repeated call finds the same
  // workspace, finishes an interrupted activation, and applies a new
  // display name; it never creates a second workspace.
  async ensureTenant({
    tenantId,
    displayName,
  }: {
    tenantId: string;
    displayName: string | undefined;
  }): Promise<ProvisionedTenant> {
    const queryRunner = this.coreDataSource.createQueryRunner();

    await queryRunner.connect();

    // A transaction-scoped try-lock: a concurrent call for the same tenant
    // is answered at once (409, retry later) instead of waiting on a pooled
    // connection while the holder's activation draws on the same pool. The
    // lock ends with the transaction whatever happens to the connection.
    try {
      await queryRunner.startTransaction();

      const [row] = (await queryRunner.query(
        'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked',
        [`avora-provisioning:${tenantId}`],
      )) as Array<{ locked: boolean }>;

      if (row?.locked !== true) {
        throw new ConflictException(
          'This tenant is being provisioned by another request; retry later',
        );
      }

      const result = await this.ensureTenantLocked({ tenantId, displayName });

      await queryRunner.commitTransaction();

      return result;
    } finally {
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction().catch(() => undefined);
      }
      await queryRunner.release();
    }
  }

  private async ensureTenantLocked({
    tenantId,
    displayName,
  }: {
    tenantId: string;
    displayName: string | undefined;
  }): Promise<ProvisionedTenant> {
    const existing = await this.workspaceRepository.findOne({
      where: { tenantId },
      withDeleted: true,
    });

    if (isDefined(existing?.deletedAt)) {
      throw new ConflictException('The tenant\'s workspace was deleted');
    }

    let workspace = existing;
    const created = !isDefined(workspace);

    if (!isDefined(workspace)) {
      workspace = await this.createWorkspace(tenantId, displayName ?? tenantId);
    } else if (
      isDefined(displayName) &&
      displayName !== workspace.displayName
    ) {
      await this.workspaceRepository.update(workspace.id, { displayName });
      await this.coreEntityCacheService.invalidate(
        'workspaceEntity',
        workspace.id,
      );
    }

    const isSettled =
      workspace.activationStatus === WorkspaceActivationStatus.ACTIVE ||
      workspace.activationStatus === WorkspaceActivationStatus.SUSPENDED;

    if (!isSettled) {
      await this.activate(workspace);
    }

    const final = await this.workspaceRepository.findOneOrFail({
      where: { id: workspace.id },
    });

    return {
      tenantId,
      workspaceId: final.id,
      status: final.activationStatus,
      created,
    };
  }

  private async createWorkspace(
    tenantId: string,
    displayName: string,
  ): Promise<WorkspaceEntity> {
    const workspaceId = v4();
    const workspaceCustomApplicationId = v4();

    try {
      return await this.coreDataSource.transaction(async (manager) => {
        const queryRunner = manager.queryRunner as QueryRunner;

        const workspace = await manager.save(
          WorkspaceEntity,
          this.workspaceRepository.create({
            id: workspaceId,
            tenantId,
            subdomain: subdomainFor(tenantId),
            displayName,
            workspaceCustomApplicationId,
            inviteHash: v4(),
            activationStatus: WorkspaceActivationStatus.PENDING_CREATION,
            // Sign-in is the identity provider's alone.
            isPasswordAuthEnabled: false,
            isGoogleAuthEnabled: false,
            isMicrosoftAuthEnabled: false,
            isPublicInviteLinkEnabled: false,
            allowImpersonation: false,
          }),
        );

        await this.applicationService.createWorkspaceCustomApplication(
          { workspaceId, applicationId: workspaceCustomApplicationId },
          queryRunner,
        );

        return workspace;
      });
    } finally {
      await this.workspaceCacheService.invalidateAndRecompute(workspaceId, [
        'flatApplicationMaps',
      ]);
    }
  }

  private async activate(workspace: WorkspaceEntity): Promise<void> {
    const user = await this.ensureProvisioningUser();

    const userWorkspace = await this.userWorkspaceRepository.findOne({
      where: { userId: user.id, workspaceId: workspace.id },
    });

    if (!isDefined(userWorkspace)) {
      await this.userWorkspaceService.create({
        userId: user.id,
        workspaceId: workspace.id,
        isExistingUser: true,
      });
    }

    this.logger.log(`Activating workspace ${workspace.id}`);

    await this.workspaceService.activateWorkspace(
      fromUserEntityToFlat(user),
      workspace,
    );
  }

  private async ensureProvisioningUser(): Promise<UserEntity> {
    const existing = await this.userRepository.findOne({
      where: { email: PROVISIONING_USER_EMAIL },
    });

    if (isDefined(existing)) {
      return existing;
    }

    await this.userRepository
      .createQueryBuilder()
      .insert()
      .values({
        email: PROVISIONING_USER_EMAIL,
        firstName: 'System',
        lastName: '',
        isEmailVerified: true,
        disabled: true,
        canImpersonate: false,
        canAccessFullAdminPanel: false,
      })
      .orIgnore()
      .execute();

    return this.userRepository.findOneOrFail({
      where: { email: PROVISIONING_USER_EMAIL },
    });
  }
}
