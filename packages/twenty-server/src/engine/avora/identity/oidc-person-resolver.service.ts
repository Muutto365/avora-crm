import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';

import { createHash } from 'crypto';

import { isDefined } from 'twenty-shared/utils';
import { WorkspaceActivationStatus } from 'twenty-shared/workspace';
import { type DataSource, Repository } from 'typeorm';

import { AvoraIdentityBindingEntity } from 'src/engine/avora/identity/avora-identity-binding.entity';
import { type CrmRoleKey } from 'src/engine/avora/identity/oidc-claims.util';
import { type VerifiedOidcPerson } from 'src/engine/avora/identity/oidc-token-verifier';
import {
  AuthException,
  AuthExceptionCode,
} from 'src/engine/core-modules/auth/auth.exception';
import { type AccessTokenJwtPayload } from 'src/engine/core-modules/auth/types/access-token-jwt-payload.type';
import { JwtTokenTypeEnum } from 'src/engine/core-modules/auth/types/jwt-token-type.enum';
import { UserWorkspaceService } from 'src/engine/core-modules/user-workspace/user-workspace.service';
import { UserWorkspaceEntity } from 'src/engine/core-modules/user-workspace/user-workspace.entity';
import { UserEntity } from 'src/engine/core-modules/user/user.entity';
import { AuthProviderEnum } from 'src/engine/core-modules/workspace/types/workspace.type';
import { WorkspaceEntity } from 'src/engine/core-modules/workspace/workspace.entity';
import { MEMBER_ROLE_LABEL } from 'src/engine/metadata-modules/permissions/constants/member-role-label.constants';
import { RoleTargetService } from 'src/engine/metadata-modules/role-target/services/role-target.service';
import { RoleEntity } from 'src/engine/metadata-modules/role/role.entity';
import { WorkspaceCacheService } from 'src/engine/workspace-cache/services/workspace-cache.service';
import { STANDARD_ROLE } from 'src/engine/workspace-manager/twenty-standard-application/constants/standard-role.constant';

const ROLE_ID_CACHE_TTL_MS = 5 * 60_000;
const LOCK_WAIT_MS = 15_000;
const LOCK_RETRY_MIN_MS = 20;
const LOCK_RETRY_MAX_MS = 250;

const UNIQUE_VIOLATION = '23505';

const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  ((error as { code?: unknown }).code === UNIQUE_VIOLATION ||
    (error as { driverError?: { code?: unknown } }).driverError?.code ===
      UNIQUE_VIOLATION);

const sleep = (milliseconds: number) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const forbidden = (message: string) =>
  new AuthException(message, AuthExceptionCode.FORBIDDEN_EXCEPTION);

// core.user.email is unique among live users; the identity provider's
// address is not an identifier here (two issuers, or a recreated account,
// can present the same one). Every bound user gets an address derived from
// (issuer, subject) that no person can register; the real address is shown
// on the workspace member only.
export const boundUserEmail = (issuer: string, subject: string): string =>
  `${createHash('sha256').update(`${issuer}\n${subject}`).digest('hex').slice(0, 32)}@users.invalid`;

@Injectable()
export class OidcPersonResolverService {
  private readonly logger = new Logger(OidcPersonResolverService.name);
  private readonly roleIdCache = new Map<
    string,
    { roleIds: Record<CrmRoleKey, string | undefined>; loadedAt: number }
  >();

  constructor(
    @InjectRepository(AvoraIdentityBindingEntity)
    private readonly bindingRepository: Repository<AvoraIdentityBindingEntity>,
    @InjectRepository(UserEntity)
    private readonly userRepository: Repository<UserEntity>,
    @InjectRepository(UserWorkspaceEntity)
    private readonly userWorkspaceRepository: Repository<UserWorkspaceEntity>,
    @InjectRepository(WorkspaceEntity)
    private readonly workspaceRepository: Repository<WorkspaceEntity>,
    @InjectRepository(RoleEntity)
    private readonly roleRepository: Repository<RoleEntity>,
    @InjectDataSource()
    private readonly coreDataSource: DataSource,
    private readonly userWorkspaceService: UserWorkspaceService,
    private readonly roleTargetService: RoleTargetService,
    private readonly workspaceCacheService: WorkspaceCacheService,
  ) {}

  // Checks run before any write: no role, or no active workspace for the
  // tenant, is refused without creating anything. Workspaces are only ever
  // created by provisioning, never here.
  async resolve(person: VerifiedOidcPerson): Promise<AccessTokenJwtPayload> {
    if (!isDefined(person.role)) {
      throw forbidden('No role in this application');
    }

    const workspace = await this.workspaceRepository.findOne({
      where: { tenantId: person.tenantId },
    });

    if (workspace?.activationStatus === WorkspaceActivationStatus.SUSPENDED) {
      throw forbidden('Tenant is suspended');
    }

    if (
      !isDefined(workspace) ||
      workspace.activationStatus !== WorkspaceActivationStatus.ACTIVE
    ) {
      throw forbidden('Tenant is not provisioned');
    }

    const roleId = (await this.roleIdsFor(workspace.id))[person.role];

    if (!isDefined(roleId)) {
      this.logger.error(
        `Workspace ${workspace.id} has no ${person.role} role to map to`,
      );
      throw forbidden('Role is not available in this workspace');
    }

    const user = await this.ensureUser(person);
    const { userWorkspaceId, workspaceMemberId } = await this.ensureMembership(
      user,
      workspace.id,
      person,
      roleId,
    );

    return {
      sub: user.id,
      userId: user.id,
      workspaceId: workspace.id,
      userWorkspaceId,
      workspaceMemberId,
      type: JwtTokenTypeEnum.ACCESS,
      authProvider: AuthProviderEnum.SSO,
      isImpersonating: false,
    };
  }

  private async roleIdsFor(
    workspaceId: string,
  ): Promise<Record<CrmRoleKey, string | undefined>> {
    const cached = this.roleIdCache.get(workspaceId);

    if (
      isDefined(cached) &&
      Date.now() - cached.loadedAt < ROLE_ID_CACHE_TTL_MS
    ) {
      return cached.roleIds;
    }

    const [adminRole, memberRole] = await Promise.all([
      this.roleRepository.findOne({
        where: {
          workspaceId,
          universalIdentifier: STANDARD_ROLE.admin.universalIdentifier,
        },
      }),
      this.roleRepository.findOne({
        where: { workspaceId, label: MEMBER_ROLE_LABEL },
      }),
    ]);

    const roleIds = { admin: adminRole?.id, member: memberRole?.id };

    this.roleIdCache.set(workspaceId, { roleIds, loadedAt: Date.now() });

    return roleIds;
  }

  // Serialises first-sight work for one key across replicas. A waiter never
  // holds a pooled connection: it tries the lock, gives the connection back
  // and retries, so the holder (whose work needs further connections from
  // the same pool) cannot be starved by requests queued behind it.
  private async withLock<TResult>(
    key: string,
    work: () => Promise<TResult>,
  ): Promise<TResult> {
    const lockKey = `avora-identity:${key}`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    let delay = LOCK_RETRY_MIN_MS;

    for (;;) {
      const queryRunner = this.coreDataSource.createQueryRunner();

      await queryRunner.connect();

      // Transaction-scoped, so the lock goes with the transaction whatever
      // happens to the work or the connection.
      try {
        await queryRunner.startTransaction();

        const [row] = (await queryRunner.query(
          'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked',
          [lockKey],
        )) as Array<{ locked: boolean }>;

        if (row?.locked === true) {
          const result = await work();

          await queryRunner.commitTransaction();

          return result;
        }

        await queryRunner.rollbackTransaction();
      } catch (error) {
        if (queryRunner.isTransactionActive) {
          await queryRunner.rollbackTransaction();
        }

        throw error;
      } finally {
        await queryRunner.release();
      }

      if (Date.now() > deadline) {
        throw new AuthException(
          'Sign-in is busy, try again',
          AuthExceptionCode.INTERNAL_SERVER_ERROR,
        );
      }

      await sleep(delay / 2 + Math.random() * delay);
      delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS);
    }
  }

  private async ensureUser(person: VerifiedOidcPerson): Promise<UserEntity> {
    const where = { issuer: person.issuer, subject: person.subject };
    const binding = await this.bindingRepository.findOne({ where });

    const userId = isDefined(binding)
      ? binding.userId
      : await this.withLock(`${person.issuer}\n${person.subject}`, () =>
          this.coreDataSource.transaction(async (manager) => {
            const existing = await manager.findOne(
              AvoraIdentityBindingEntity,
              { where },
            );

            if (isDefined(existing)) {
              return existing.userId;
            }

            const created = await manager.save(
              UserEntity,
              manager.create(UserEntity, {
                email: boundUserEmail(person.issuer, person.subject),
                firstName: person.firstName,
                lastName: person.lastName,
                isEmailVerified: true,
                canImpersonate: false,
                canAccessFullAdminPanel: false,
              }),
            );

            await manager.insert(AvoraIdentityBindingEntity, {
              ...where,
              userId: created.id,
            });

            return created.id;
          }),
        );

    const user = await this.userRepository.findOne({ where: { id: userId } });

    if (!isDefined(user) || user.disabled) {
      throw forbidden('Account is not available');
    }

    return user;
  }

  private async readMembership(workspaceId: string, userId: string) {
    const userWorkspace = await this.userWorkspaceRepository.findOne({
      where: { userId, workspaceId },
    });

    const { flatWorkspaceMemberMaps, userWorkspaceRoleMap } =
      await this.workspaceCacheService.getOrRecompute(workspaceId, [
        'flatWorkspaceMemberMaps',
        'userWorkspaceRoleMap',
      ]);

    return {
      userWorkspace,
      workspaceMemberId: flatWorkspaceMemberMaps.idByUserId[userId],
      currentRoleId: isDefined(userWorkspace)
        ? userWorkspaceRoleMap[userWorkspace.id]
        : undefined,
    };
  }

  // A member's email is unique within a workspace, and two accounts may
  // present the same address; the later one shows its bound address.
  private async memberEmail(
    workspaceId: string,
    presentedEmail: string | undefined,
    boundEmail: string,
  ): Promise<string> {
    if (!isDefined(presentedEmail)) {
      return boundEmail;
    }

    const { flatWorkspaceMemberMaps } =
      await this.workspaceCacheService.getOrRecompute(workspaceId, [
        'flatWorkspaceMemberMaps',
      ]);

    const wanted = presentedEmail.toLowerCase();
    const isTaken = Object.values(flatWorkspaceMemberMaps.byId).some(
      (member) => member?.userEmail?.toLowerCase() === wanted,
    );

    return isTaken ? boundEmail : presentedEmail;
  }

  // The identity provider is the source of roles: the mapped role is checked
  // on every request and written only when it differs, so a role removed
  // there is removed here on the next request.
  private async ensureMembership(
    user: UserEntity,
    workspaceId: string,
    person: VerifiedOidcPerson,
    roleId: string,
  ): Promise<{ userWorkspaceId: string; workspaceMemberId: string }> {
    const current = await this.readMembership(workspaceId, user.id);

    if (
      isDefined(current.userWorkspace) &&
      isDefined(current.workspaceMemberId) &&
      current.currentRoleId === roleId
    ) {
      return {
        userWorkspaceId: current.userWorkspace.id,
        workspaceMemberId: current.workspaceMemberId,
      };
    }

    await this.withLock(`${user.id}\n${workspaceId}`, async () => {
      const locked = await this.readMembership(workspaceId, user.id);

      const userWorkspace =
        locked.userWorkspace ??
        (await this.userWorkspaceService.create({
          userId: user.id,
          workspaceId,
          isExistingUser: true,
        }));

      if (!isDefined(locked.workspaceMemberId)) {
        const createMember = (email: string) =>
          this.userWorkspaceService.createWorkspaceMember(workspaceId, {
            id: user.id,
            firstName: user.firstName,
            lastName: user.lastName,
            email,
            locale: user.locale,
          });
        const email = await this.memberEmail(
          workspaceId,
          person.email,
          user.email,
        );

        try {
          await createMember(email);
        } catch (error) {
          // Another account took the presented address between the check
          // and the insert (the lock is per account, not per address).
          if (email === user.email || !isUniqueViolation(error)) {
            throw error;
          }
          await createMember(user.email);
        }
      }

      if (locked.currentRoleId !== roleId) {
        // Written directly, not through the role-assignment API: that API
        // refuses to demote the last admin, but here the identity provider
        // decides, and a demotion there must take effect.
        await this.roleTargetService.createMany({
          createRoleTargetInputs: [
            {
              roleId,
              targetId: userWorkspace.id,
              targetMetadataForeignKey: 'userWorkspaceId',
            },
          ],
          workspaceId,
        });
      }

      await this.workspaceCacheService.invalidateAndRecompute(workspaceId, [
        'flatWorkspaceMemberMaps',
        'userWorkspaceRoleMap',
      ]);
    });

    const settled = await this.readMembership(workspaceId, user.id);

    if (
      !isDefined(settled.userWorkspace) ||
      !isDefined(settled.workspaceMemberId)
    ) {
      throw new AuthException(
        'Membership could not be created',
        AuthExceptionCode.INTERNAL_SERVER_ERROR,
      );
    }

    return {
      userWorkspaceId: settled.userWorkspace.id,
      workspaceMemberId: settled.workspaceMemberId,
    };
  }
}
