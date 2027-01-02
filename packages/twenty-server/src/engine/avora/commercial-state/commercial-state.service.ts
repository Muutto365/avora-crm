import { Injectable, Logger } from '@nestjs/common';

import { isDefined } from 'twenty-shared/utils';

import { type LeadEvent } from 'src/engine/avora/booking-events/booking-event.util';
import { type AvoraOpportunityCommercialChangeEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-change.entity';
import { type AvoraOpportunityCommercialStateEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-state.entity';
import {
  buildSnapshot,
  type LiveFields,
  NO_RECORD,
} from 'src/engine/avora/commercial-state/commercial-state-snapshot.util';
import { CommercialStateSettings } from 'src/engine/avora/commercial-state/commercial-state.settings';
import {
  type ChangeOutcome,
  type ClaimResult,
  CommercialStateStore,
  type OpportunityKey,
  type ReleaseResult,
} from 'src/engine/avora/commercial-state/commercial-state.store';
import {
  type CommercialChange,
  type CommercialStateSnapshot,
  withoutSource,
} from 'src/engine/avora/commercial-state/commercial-state.types';
import {
  isPartnerOpportunity,
  PERSON_DO_NOT_CONTACT_FIELD,
} from 'src/engine/avora/provisioning/sales-fields.service';
import { getWorkspaceContext } from 'src/engine/twenty-orm/storage/orm-workspace-context.storage';
import { buildSystemAuthContext } from 'src/engine/twenty-orm/utils/build-system-auth-context.util';
import { WorkspaceOrmManager } from 'src/engine/twenty-orm/workspace-orm.manager';
import { OpportunityWorkspaceEntity } from 'src/modules/opportunity/standard-objects/opportunity.workspace-entity';
import { PersonWorkspaceEntity } from 'src/modules/person/standard-objects/person.workspace-entity';

// The opportunity does not exist in this workspace, or is in the trash where
// that matters.
export class OpportunityNotFoundError extends Error {}

// A lead's own event arrives within minutes; a state still without a record
// after this is one whose erasure was missed.
export const RECORD_WAIT_MILLISECONDS = 7 * 24 * 60 * 60 * 1000;

export type OpportunityPermissions = {
  canRead: boolean;
  canUpdate: boolean;
  canReadPeople: boolean;
};

@Injectable()
export class CommercialStateService {
  private readonly logger = new Logger(CommercialStateService.name);

  constructor(
    private readonly workspaceOrmManager: WorkspaceOrmManager,
    private readonly store: CommercialStateStore,
    private readonly settings: CommercialStateSettings,
  ) {}

  async snapshot(tenantId: string, key: OpportunityKey): Promise<CommercialStateSnapshot> {
    return (await this.snapshotWithHistory(tenantId, key)).snapshot;
  }

  async snapshotWithHistory(
    tenantId: string,
    key: OpportunityKey,
  ): Promise<{
    snapshot: CommercialStateSnapshot;
    changes: AvoraOpportunityCommercialChangeEntity[];
  }> {
    const { state, changes } = await this.store.read(key);
    const live = await this.readLive(key);

    if (!isDefined(live)) {
      await this.eraseIfAbandoned(key, state);

      throw new OpportunityNotFoundError();
    }

    return {
      snapshot: buildSnapshot(tenantId, key.opportunityId, live, state, changes),
      changes,
    };
  }

  // By its lead, which may be asked about before its record is here: then the
  // fields of the record are not known.
  async snapshotOfLead(tenantId: string, key: OpportunityKey): Promise<CommercialStateSnapshot> {
    const { state, changes } = await this.store.read(key);
    const live = await this.readLive(key);

    if (!isDefined(live) && (await this.eraseIfAbandoned(key, state))) {
      return buildSnapshot(tenantId, key.opportunityId, NO_RECORD, null, []);
    }

    return buildSnapshot(tenantId, key.opportunityId, live ?? NO_RECORD, state, changes);
  }

  // For good, also when a record was made anew: what the customer had asked for
  // went with the first.
  async isErased(key: OpportunityKey): Promise<boolean> {
    return this.store.isErased(key);
  }

  async writeToLead<TResult>(
    key: OpportunityKey,
    write: (live: LiveFields) => Promise<TResult>,
  ): Promise<TResult> {
    const live = await this.readLive(key);

    if (!isDefined(live) && (await this.store.isErased(key))) {
      throw new OpportunityNotFoundError();
    }

    const result = await write(live ?? NO_RECORD);

    if (isDefined(live) || (await this.store.isErased(key))) {
      await this.assertNotErasedMeanwhile(key);
    }

    return result;
  }

  isEnabledFor(tenantId: string): boolean {
    return this.settings.isEnabledFor(tenantId);
  }

  async recordOfLead(
    key: OpportunityKey,
    changes: readonly CommercialChange[],
  ): Promise<ChangeOutcome[]> {
    return this.writeToLead(key, () => this.store.record(key, changes));
  }

  // Also on a trashed opportunity: what the customer said still holds if it is
  // restored.
  async record(
    key: OpportunityKey,
    changes: readonly CommercialChange[],
  ): Promise<ChangeOutcome[]> {
    return this.writeTo(key, () => this.store.record(key, changes));
  }

  async correct(
    key: OpportunityKey,
    change: CommercialChange,
    expectedVersion: number,
  ): Promise<ChangeOutcome> {
    const [outcome] = await this.writeToVisible(key, () =>
      this.store.record(key, [change], expectedVersion),
    );

    return outcome;
  }

  async claim(key: OpportunityKey, subject: string): Promise<ClaimResult> {
    return this.writeToVisible(key, () => this.store.claim(key, subject));
  }

  async release(
    key: OpportunityKey,
    parties: { subject: string; heldBy: string },
  ): Promise<ReleaseResult> {
    return this.writeTo(key, () => this.store.release(key, parties));
  }

  // A lead opened again is a new conversation: what was settled before no
  // longer is. What the customer asked for about contact, and a person's claim,
  // stand.
  async recordReopened(
    tenantId: string,
    key: OpportunityKey,
    event: Pick<LeadEvent, 'id' | 'actor' | 'occurredAt'>,
  ): Promise<void> {
    if (!this.isEnabledFor(tenantId)) {
      return;
    }

    try {
      await this.record(key, [
        {
          ...withoutSource,
          idempotencyKey: `reopen:${event.id}`,
          kind: 'reopen',
          code: null,
          until: null,
          untilReason: null,
          taskRef: null,
          actor: event.actor,
          occurredAt: new Date(event.occurredAt),
          supersedesId: null,
        },
      ]);
    } catch (error) {
      if (!(error instanceof OpportunityNotFoundError)) {
        throw error;
      }

      this.logger.warn(`Lead event ${event.id}: opportunity ${key.opportunityId} is gone`);
    }
  }

  // What the person's role lets them do with opportunities, and see of their
  // contacts, as everywhere else in the CRM.
  async opportunityPermissions(
    workspaceId: string,
    userWorkspaceId: string,
  ): Promise<OpportunityPermissions> {
    return this.workspaceOrmManager.executeInWorkspaceContext(() => {
      const { objectIdByNameSingular, permissionsPerRoleId, userWorkspaceRoleMap } =
        getWorkspaceContext();
      const roleId: string | undefined = userWorkspaceRoleMap[userWorkspaceId];
      const permissionsOn = (object: string) =>
        isDefined(roleId)
          ? permissionsPerRoleId[roleId]?.[objectIdByNameSingular[object]]
          : undefined;
      const permissions = permissionsOn('opportunity');
      const canRead = permissions?.canReadObjectRecords === true;

      return {
        canRead,
        canUpdate: canRead && permissions?.canUpdateObjectRecords === true,
        canReadPeople: permissionsOn('person')?.canReadObjectRecords === true,
      };
    }, buildSystemAuthContext(workspaceId));
  }

  private async writeTo<TResult>(
    key: OpportunityKey,
    write: () => Promise<TResult>,
  ): Promise<TResult> {
    if (!isDefined(await this.readLive(key))) {
      throw new OpportunityNotFoundError();
    }

    const result = await write();

    await this.assertNotErasedMeanwhile(key);

    return result;
  }

  // Destroyed during a write, its erasure may have run before it.
  private async assertNotErasedMeanwhile(key: OpportunityKey): Promise<void> {
    if (!isDefined(await this.readLive(key))) {
      await this.store.erase(key);

      throw new OpportunityNotFoundError();
    }
  }

  private async eraseIfAbandoned(
    key: OpportunityKey,
    state: AvoraOpportunityCommercialStateEntity | null,
  ): Promise<boolean> {
    if (
      !isDefined(state) ||
      state.createdAt.getTime() > Date.now() - RECORD_WAIT_MILLISECONDS
    ) {
      return false;
    }

    await this.store.erase(key);

    return true;
  }

  private async writeToVisible<TResult>(
    key: OpportunityKey,
    write: () => Promise<TResult>,
  ): Promise<TResult> {
    if ((await this.readLive(key))?.isDeleted !== false) {
      throw new OpportunityNotFoundError();
    }

    return this.writeTo(key, write);
  }

  private async readLive({
    workspaceId,
    opportunityId,
  }: OpportunityKey): Promise<LiveFields | undefined> {
    return this.workspaceOrmManager.executeInWorkspaceContext(async () => {
      const opportunity = await this.workspaceOrmManager
        .getRepository(OpportunityWorkspaceEntity, { shouldBypassPermissionChecks: true })
        .findOne({ where: { id: opportunityId }, withDeleted: true });

      if (!isDefined(opportunity)) {
        return undefined;
      }

      // Also from the trash: they asked not to be contacted all the same.
      const contact = isDefined(opportunity.pointOfContactId)
        ? await this.workspaceOrmManager
            .getRepository(PersonWorkspaceEntity, { shouldBypassPermissionChecks: true })
            .findOne({ where: { id: opportunity.pointOfContactId }, withDeleted: true })
        : null;
      const mark = (contact as Record<string, unknown> | null)?.[PERSON_DO_NOT_CONTACT_FIELD];

      return {
        stage: opportunity.stage ?? null,
        ownerId: opportunity.ownerId ?? null,
        isDeleted: isDefined(opportunity.deletedAt),
        doNotContact: typeof mark === 'boolean' ? mark : null,
        isPartnerRequest: isPartnerOpportunity(opportunity),
      };
    }, buildSystemAuthContext(workspaceId));
  }
}
