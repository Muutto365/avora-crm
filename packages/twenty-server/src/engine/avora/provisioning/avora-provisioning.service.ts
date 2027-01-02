import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';

import { createHash } from 'crypto';

import { isDefined } from 'twenty-shared/utils';
import { WorkspaceActivationStatus } from 'twenty-shared/workspace';
import { type DataSource, type QueryRunner, Repository } from 'typeorm';
import { v4 } from 'uuid';

import { BookingPipelineService } from 'src/engine/avora/booking-events/booking-pipeline.service';
import { parseOidcBearerConfig } from 'src/engine/avora/identity/oidc-bearer.config';
import { SalesFieldsService } from 'src/engine/avora/provisioning/sales-fields.service';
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

export type TenantStatus = {
  tenantId: string;
  workspaceId: string;
  status: WorkspaceActivationStatus;
};

export type ProvisionedTenant = TenantStatus & { created: boolean };

export type SuspensionAction = 'suspend' | 'resume';

// The 409 answers' codes, carried in the error message as the endpoint's
// other errors carry theirs. The lifecycle retries only BUSY; DELETED and
// NOT_PROVISIONED mean there is nothing to suspend or resume. PROTECTED is
// never retried and needs a person: the call named a tenant that must not
// be suspended.
export const PROVISIONING_CONFLICT_CODE = {
  BUSY: 'busy',
  DELETED: 'deleted',
  NOT_PROVISIONED: 'not_provisioned',
  PROTECTED: 'protected',
} as const;

// A tenant pinned by a `fixed` binding is the operator's own: its people
// sign in through that binding, so suspending it would lock out the staff
// who run every other tenant. The same environment the identity module
// validates at boot, so a malformed value has already stopped the server.
const readProtectedTenantIds = (
  env: Record<string, string | undefined>,
): ReadonlySet<string> =>
  new Set(
    parseOidcBearerConfig(env).bindings.flatMap((binding) =>
      binding.mode === 'fixed' ? [binding.tenantId] : [],
    ),
  );

// Each action moves only between these two states; any other state is
// reported back unchanged when it is already the target.
const SUSPENSION_TRANSITIONS: Record<
  SuspensionAction,
  { from: WorkspaceActivationStatus; to: WorkspaceActivationStatus }
> = {
  suspend: {
    from: WorkspaceActivationStatus.ACTIVE,
    to: WorkspaceActivationStatus.SUSPENDED,
  },
  resume: {
    from: WorkspaceActivationStatus.SUSPENDED,
    to: WorkspaceActivationStatus.ACTIVE,
  },
};

// Subdomains are unused here (no web client) but unique and at most 30
// characters upstream, so a tenant id does not fit; a digest of it does.
const subdomainFor = (tenantId: string) =>
  `t${createHash('sha256').update(tenantId).digest('hex').slice(0, 29)}`;

@Injectable()
export class AvoraProvisioningService {
  private readonly logger = new Logger(AvoraProvisioningService.name);
  private readonly protectedTenantIds = readProtectedTenantIds(process.env);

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
    private readonly bookingPipelineService: BookingPipelineService,
    private readonly salesFieldsService: SalesFieldsService,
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
    return this.withTenantLock(tenantId, () =>
      this.ensureTenantLocked({ tenantId, displayName }),
    );
  }

  // Suspension uses upstream's own workspace state: a suspended workspace
  // keeps all its data and refuses every token. Idempotent: suspending a
  // suspended workspace, or resuming an active one, changes nothing. A
  // workspace whose provisioning has not finished is neither: suspending it
  // would stop provisioning from finishing, and resuming it would mark a
  // workspace without its data model active.
  async setSuspension({
    tenantId,
    action,
  }: {
    tenantId: string;
    action: SuspensionAction;
  }): Promise<TenantStatus> {
    if (action === 'suspend' && this.protectedTenantIds.has(tenantId)) {
      this.logger.warn(`Refused to suspend protected tenant ${tenantId}`);

      throw new ConflictException(PROVISIONING_CONFLICT_CODE.PROTECTED);
    }

    return this.withTenantLock(tenantId, async () => {
      const workspace = await this.workspaceRepository.findOne({
        where: { tenantId },
        withDeleted: true,
      });

      if (!isDefined(workspace)) {
        throw new NotFoundException('not_found');
      }

      if (isDefined(workspace.deletedAt)) {
        throw new ConflictException(PROVISIONING_CONFLICT_CODE.DELETED);
      }

      const { from, to } = SUSPENSION_TRANSITIONS[action];

      if (workspace.activationStatus === from) {
        this.logger.log(
          `${action === 'suspend' ? 'Suspending' : 'Resuming'} workspace ${workspace.id}`,
        );

        if (action === 'suspend') {
          await this.workspaceService.suspendWorkspace(workspace.id);
        } else {
          await this.workspaceService.reactivateWorkspace(workspace.id);
        }
      } else if (workspace.activationStatus !== to) {
        throw new ConflictException(
          PROVISIONING_CONFLICT_CODE.NOT_PROVISIONED,
        );
      }

      const final = await this.workspaceRepository.findOneOrFail({
        where: { id: workspace.id },
      });

      return {
        tenantId,
        workspaceId: final.id,
        status: final.activationStatus,
      };
    });
  }

  private async withTenantLock<TResult>(
    tenantId: string,
    work: () => Promise<TResult>,
  ): Promise<TResult> {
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
        throw new ConflictException(PROVISIONING_CONFLICT_CODE.BUSY);
      }

      const result = await work();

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
      throw new ConflictException(PROVISIONING_CONFLICT_CODE.DELETED);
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

    // A suspended workspace stays suspended: provisioning applies the display
    // name only, and only resume lifts the suspension.
    const isSettled =
      workspace.activationStatus === WorkspaceActivationStatus.ACTIVE ||
      workspace.activationStatus === WorkspaceActivationStatus.SUSPENDED;

    if (!isSettled) {
      await this.activate(workspace);
    }

    const final = await this.workspaceRepository.findOneOrFail({
      where: { id: workspace.id },
    });

    // On every call, so a workspace from before these fields, or a tenant
    // that got its booking service after its workspace, is brought up to date
    // by provisioning it again.
    if (final.activationStatus === WorkspaceActivationStatus.ACTIVE) {
      await this.salesFieldsService.ensureForWorkspace(final.id);
      await this.bookingPipelineService.ensureForTenant({
        tenantId,
        workspaceId: final.id,
      });
    }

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

    // A tenant's workspace holds that business's own records only: none of
    // upstream's example companies, people and opportunities.
    await this.workspaceService.activateWorkspace(
      fromUserEntityToFlat(user),
      workspace,
      { prefillSampleRecords: false },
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
