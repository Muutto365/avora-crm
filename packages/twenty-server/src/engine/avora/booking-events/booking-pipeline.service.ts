import { Injectable, Logger } from '@nestjs/common';

import { STANDARD_OBJECTS } from 'twenty-shared/metadata';
import { FieldMetadataType } from 'twenty-shared/types';
import { isDefined } from 'twenty-shared/utils';
import { In } from 'typeorm';
import { v4 } from 'uuid';

import {
  BookingCrmWriterService,
  CREATED_BY,
} from 'src/engine/avora/booking-events/booking-crm-writer.service';
import {
  BOOKING_PIPELINE_STAGES,
  stableId,
} from 'src/engine/avora/booking-events/booking-event.util';
import { BookingEventsSettings } from 'src/engine/avora/booking-events/booking-events.controller';
import {
  newestStageMarker,
  STAGE_REPAIR_NOTE_TITLE,
  type StageMarker,
  stageSetLine,
} from 'src/engine/avora/booking-events/booking-stage-marker.util';
import { FieldMetadataService } from 'src/engine/metadata-modules/field-metadata/services/field-metadata.service';
import { findFlatEntityByUniversalIdentifier } from 'src/engine/metadata-modules/flat-entity/utils/find-flat-entity-by-universal-identifier.util';
import { type FlatFieldMetadata } from 'src/engine/metadata-modules/flat-field-metadata/types/flat-field-metadata.type';
import { isFlatFieldMetadataOfType } from 'src/engine/metadata-modules/flat-field-metadata/utils/is-flat-field-metadata-of-type.util';
import { buildSystemAuthContext } from 'src/engine/twenty-orm/utils/build-system-auth-context.util';
import { type WorkspaceRepository } from 'src/engine/twenty-orm/repository/workspace-repository';
import { WorkspaceOrmManager } from 'src/engine/twenty-orm/workspace-orm.manager';
import { WorkspaceCacheService } from 'src/engine/workspace-cache/services/workspace-cache.service';
import { NoteTargetWorkspaceEntity } from 'src/modules/note/standard-objects/note-target.workspace-entity';
import { NoteWorkspaceEntity } from 'src/modules/note/standard-objects/note.workspace-entity';
import { OpportunityWorkspaceEntity } from 'src/modules/opportunity/standard-objects/opportunity.workspace-entity';

const REPAIR_BATCH_SIZE = 50;

const BOOKING_STAGE_VALUES: ReadonlySet<string> = new Set(
  BOOKING_PIPELINE_STAGES.map(({ value }) => value),
);

type StoredNote = {
  id: string;
  title?: string | null;
  bodyV2?: { markdown?: unknown } | null;
  createdBy?: { source?: unknown; name?: unknown } | null;
};
type MarkedNote = { id: string; marker: StageMarker; isByBooking: boolean };

export type StageRepairResult = {
  checked: number;
  repaired: number;
  leftAlone: number;
};

// The opportunity stages a booking service's events use, in the workspaces
// of the tenants that have one, and the opportunities written before their
// workspace had them.
@Injectable()
export class BookingPipelineService {
  private readonly logger = new Logger(BookingPipelineService.name);

  constructor(
    private readonly settings: BookingEventsSettings,
    private readonly fieldMetadataService: FieldMetadataService,
    private readonly workspaceCacheService: WorkspaceCacheService,
    private readonly workspaceOrmManager: WorkspaceOrmManager,
    private readonly bookingCrmWriterService: BookingCrmWriterService,
  ) {}

  // Idempotent, and nothing for a tenant without a booking service.
  async ensureForTenant({
    tenantId,
    workspaceId,
  }: {
    tenantId: string;
    workspaceId: string;
  }): Promise<void> {
    if (!isDefined(this.settings.viewClients.forTenant(tenantId))) {
      return;
    }

    const { added, defaultStage } = await this.ensureStages(workspaceId);
    const { checked, repaired, leftAlone } = await this.repairStages(
      workspaceId,
      defaultStage,
    );

    const linked =
      await this.bookingCrmWriterService.linkCompaniesOfBusinessRequests(
        workspaceId,
      );

    this.logger.log(
      `Booking pipeline of workspace ${workspaceId}: ${added} stages added; ` +
        `${checked} booking opportunities checked, ${repaired} given their stage, ${leftAlone} left as people have them; ` +
        `${linked} business requests given their company`,
    );
  }

  // Adds the options that are missing, after the ones there are. Existing
  // options are passed through untouched: a person may have renamed,
  // recoloured, reordered or added to them.
  private async ensureStages(
    workspaceId: string,
  ): Promise<{ added: number; defaultStage: string | undefined }> {
    const { flatFieldMetadataMaps } =
      await this.workspaceCacheService.getOrRecompute(workspaceId, [
        'flatFieldMetadataMaps',
      ]);
    const stageField = findFlatEntityByUniversalIdentifier<FlatFieldMetadata>({
      flatEntityMaps: flatFieldMetadataMaps,
      universalIdentifier:
        STANDARD_OBJECTS.opportunity.fields.stage.universalIdentifier,
    });

    if (
      !isDefined(stageField) ||
      !isFlatFieldMetadataOfType(stageField, FieldMetadataType.SELECT)
    ) {
      throw new Error(
        `Workspace ${workspaceId} has no opportunity stage field`,
      );
    }

    const options = stageField.options ?? [];
    const existingValues = new Set(options.map(({ value }) => value));
    const lastPosition = Math.max(
      -1,
      ...options.map(({ position }) => position),
    );
    const missingOptions = BOOKING_PIPELINE_STAGES.filter(
      ({ value }) => !existingValues.has(value),
    ).map((stage, index) => ({
      ...stage,
      id: v4(),
      position: lastPosition + 1 + index,
    }));

    if (missingOptions.length > 0) {
      await this.fieldMetadataService.updateOneField({
        workspaceId,
        updateFieldInput: {
          id: stageField.id,
          options: [...options, ...missingOptions],
        },
      });
    }

    // Select defaults are stored quoted.
    const defaultStage =
      typeof stageField.defaultValue === 'string'
        ? stageField.defaultValue.replace(/^'(.*)'$/, '$1')
        : undefined;

    return { added: missingOptions.length, defaultStage };
  }

  // An opportunity is repaired when its newest stage marker is booking's own,
  // names a stage the workspace could not take, and the opportunity is still
  // where that write left it. The repair's own marker then says the stage was
  // set, so a later run never moves an opportunity a person moved back.
  private async repairStages(
    workspaceId: string,
    defaultStage: string | undefined,
  ): Promise<StageRepairResult> {
    return this.workspaceOrmManager.executeInWorkspaceContext(async () => {
      const opportunities = await this.workspaceOrmManager
        .getRepository(OpportunityWorkspaceEntity, {
          shouldBypassPermissionChecks: true,
        })
        .find({
          select: ['id', 'stage'],
          where: {
            createdBy: { source: CREATED_BY.source, name: CREATED_BY.name },
          },
        });
      const result: StageRepairResult = {
        checked: opportunities.length,
        repaired: 0,
        leftAlone: 0,
      };

      for (
        let start = 0;
        start < opportunities.length;
        start += REPAIR_BATCH_SIZE
      ) {
        const batch = opportunities.slice(start, start + REPAIR_BATCH_SIZE);
        const newestNotes = await this.newestMarkedNotes(
          batch.map(({ id }) => id),
        );

        for (const { id, stage } of batch) {
          const note = newestNotes.get(id);

          if (!isDefined(note) || !note.isByBooking) {
            continue;
          }

          const { marker } = note;

          // A plain marker does not say whether its stage was applied. Only
          // the stages the workspace lacked can have been refused.
          if (
            marker.kind === 'set' ||
            !BOOKING_STAGE_VALUES.has(marker.stage) ||
            marker.stage === stage
          ) {
            continue;
          }

          const isWhereBookingLeftIt =
            stage === marker.keptStage ||
            (marker.kind === 'plain' && stage === defaultStage);

          if (
            isWhereBookingLeftIt &&
            (await this.repairOne(id, stage, marker.stage, note.id))
          ) {
            result.repaired += 1;
          } else {
            result.leftAlone += 1;
          }
        }
      }

      return result;
    }, buildSystemAuthContext(workspaceId));
  }

  private async newestMarkedNotes(
    opportunityIds: string[],
    noteTargetRepository: Pick<
      WorkspaceRepository<NoteTargetWorkspaceEntity>,
      'find'
    > = this.workspaceOrmManager.getRepository(NoteTargetWorkspaceEntity, {
      shouldBypassPermissionChecks: true,
    }),
  ): Promise<Map<string, MarkedNote>> {
    const targets = await noteTargetRepository.find({
      where: { targetOpportunityId: In(opportunityIds) },
      relations: ['note'],
      order: { createdAt: 'DESC' },
    });
    const notesByOpportunity = new Map<string, StoredNote[]>();

    for (const target of targets) {
      const { targetOpportunityId, note } = target as {
        targetOpportunityId?: string | null;
        note?: StoredNote | null;
      };

      if (isDefined(targetOpportunityId) && isDefined(note)) {
        const notes = notesByOpportunity.get(targetOpportunityId) ?? [];

        notes.push(note);
        notesByOpportunity.set(targetOpportunityId, notes);
      }
    }

    const newest = new Map<string, MarkedNote>();

    for (const [opportunityId, notes] of notesByOpportunity) {
      const found = newestStageMarker(
        notes.map(({ title, bodyV2 }) => ({ title, markdown: bodyV2?.markdown })),
      );

      if (!isDefined(found)) {
        continue;
      }

      const { id, createdBy } = notes[found.index];

      newest.set(opportunityId, {
        id,
        marker: found.marker,
        isByBooking:
          createdBy?.source === CREATED_BY.source &&
          createdBy?.name === CREATED_BY.name,
      });
    }

    return newest;
  }

  private async repairOne(
    opportunityId: string,
    currentStage: string,
    stage: string,
    markedNoteId: string,
  ): Promise<boolean> {
    return this.workspaceOrmManager.runInWorkspaceTransaction(
      async (transactionScope) => {
        const permissions = { shouldBypassPermissionChecks: true } as const;
        const noteTargetRepository =
          transactionScope.getRepository<NoteTargetWorkspaceEntity>(
            'noteTarget',
            permissions,
          );
        // An event may have been written since the batch was read: its note
        // then says what the stage should be, not the one read before.
        const newest = (
          await this.newestMarkedNotes([opportunityId], noteTargetRepository)
        ).get(opportunityId);

        if (newest?.id !== markedNoteId) {
          return false;
        }

        // Only while it is still in the stage that was read: a person may be
        // moving it right now.
        const { affected } = await transactionScope
          .getRepository<OpportunityWorkspaceEntity>('opportunity', permissions)
          .update({ id: opportunityId, stage: currentStage }, { stage });

        if (affected === 0) {
          return false;
        }

        const noteId = stableId(`${markedNoteId}#stage-repair`);

        await transactionScope
          .getRepository<NoteWorkspaceEntity>('note', permissions)
          .insert(
            {
              id: noteId,
              title: STAGE_REPAIR_NOTE_TITLE,
              bodyV2: { blocknote: null, markdown: stageSetLine(stage) },
              position: 0,
              createdBy: CREATED_BY,
            },
            { onConflictDoNothing: true },
          );
        await noteTargetRepository.insert(
          {
            id: stableId(`${noteId}#target`),
            noteId,
            targetOpportunityId: opportunityId,
          },
          { onConflictDoNothing: true },
        );

        return true;
      },
    );
  }
}
