import { Injectable, Logger } from '@nestjs/common';

import { STANDARD_OBJECTS } from 'twenty-shared/metadata';
import { FieldMetadataType } from 'twenty-shared/types';
import { isDefined } from 'twenty-shared/utils';
import { v4 } from 'uuid';

import { type CreateFieldInput } from 'src/engine/metadata-modules/field-metadata/dtos/create-field.input';
import { FieldMetadataService } from 'src/engine/metadata-modules/field-metadata/services/field-metadata.service';
import { findFlatEntityByUniversalIdentifier } from 'src/engine/metadata-modules/flat-entity/utils/find-flat-entity-by-universal-identifier.util';
import { type FlatFieldMetadata } from 'src/engine/metadata-modules/flat-field-metadata/types/flat-field-metadata.type';
import { isFlatFieldMetadataOfType } from 'src/engine/metadata-modules/flat-field-metadata/utils/is-flat-field-metadata-of-type.util';
import { type FlatObjectMetadata } from 'src/engine/metadata-modules/flat-object-metadata/types/flat-object-metadata.type';
import { WorkspaceCacheService } from 'src/engine/workspace-cache/services/workspace-cache.service';

type SalesField = Pick<
  CreateFieldInput,
  'name' | 'label' | 'type' | 'icon' | 'isUnique' | 'defaultValue' | 'isUIEditable'
> & {
  options?: readonly { value: string; label: string; color: string }[];
};

type WantedFields = Partial<Record<'company' | 'person' | 'opportunity', SalesField[]>>;

const LAST_CONTACTED_AT: SalesField = {
  name: 'lastContactedAt',
  label: 'Last contacted',
  type: FieldMetadataType.DATE_TIME,
  icon: 'IconClock',
};

// The customer asked not to be contacted. Set by a person, or by booking when
// a lead is closed that way; cleared by a person only.
export const PERSON_DO_NOT_CONTACT_FIELD = 'doNotContact';

// The fields the sales service writes, which upstream's data model does not
// have. The names and values are its contract ("What the CRM must have" in
// its API document): a rename here breaks its writes.
export const SALES_FIELDS: Record<'company' | 'person', SalesField[]> = {
  company: [
    {
      name: 'prospectStage',
      label: 'Sales status',
      type: FieldMetadataType.SELECT,
      icon: 'IconTargetArrow',
      options: [
        { value: 'NEW', label: 'New', color: 'blue' },
        { value: 'CONTACTED', label: 'Contacted', color: 'sky' },
        { value: 'QUALIFIED', label: 'Qualified', color: 'purple' },
        { value: 'CUSTOMER', label: 'Customer', color: 'green' },
        { value: 'DISQUALIFIED', label: 'Not a fit', color: 'gray' },
        { value: 'DO_NOT_CONTACT', label: 'Do not contact', color: 'red' },
      ],
    },
    {
      name: 'source',
      label: 'Source',
      type: FieldMetadataType.SELECT,
      icon: 'IconDownload',
      options: [
        { value: 'INSIGHTS', label: 'Prospecting', color: 'blue' },
        { value: 'IMPORT', label: 'Import', color: 'orange' },
        { value: 'MANUAL', label: 'By hand', color: 'gray' },
      ],
    },
    LAST_CONTACTED_AT,
    {
      name: 'sidosActorId',
      label: 'Organization ID',
      type: FieldMetadataType.TEXT,
      icon: 'IconKey',
      isUnique: true,
    },
    {
      name: 'sidosRef',
      label: 'Organization reference',
      type: FieldMetadataType.TEXT,
      icon: 'IconLink',
    },
    {
      name: 'businessId',
      label: 'Business ID',
      type: FieldMetadataType.TEXT,
      icon: 'IconId',
    },
    {
      name: 'queryRef',
      label: 'Found by',
      type: FieldMetadataType.TEXT,
      icon: 'IconSearch',
    },
    {
      name: 'employees',
      label: 'Employees',
      type: FieldMetadataType.NUMBER,
      icon: 'IconUsers',
    },
  ],
  person: [
    LAST_CONTACTED_AT,
    {
      name: 'city',
      label: 'City',
      type: FieldMetadataType.TEXT,
      icon: 'IconMap',
    },
    {
      name: PERSON_DO_NOT_CONTACT_FIELD,
      label: 'Do not contact',
      type: FieldMetadataType.BOOLEAN,
      icon: 'IconPhoneOff',
      defaultValue: false,
    },
  ],
};

// Whether the sale is a partner company's request, as the booking service said:
// its customer is the company, and the person moved is not one. Set by booking's
// events only, and never taken back.
export const OPPORTUNITY_PARTNER_REQUEST_FIELD = 'partnerRequest';

export const isPartnerOpportunity = (opportunity: object | null): boolean =>
  (opportunity as Record<string, unknown> | null)?.[OPPORTUNITY_PARTNER_REQUEST_FIELD] === true;

// Apart from SALES_FIELDS: only a workspace that gets such requests has it.
export const PARTNER_REQUEST_FIELDS: WantedFields = {
  opportunity: [
    {
      name: OPPORTUNITY_PARTNER_REQUEST_FIELD,
      label: 'Partner request',
      type: FieldMetadataType.BOOLEAN,
      icon: 'IconBuildingSkyscraper',
      defaultValue: false,
      isUIEditable: false,
    },
  ],
};

// Gives a workspace the fields of SALES_FIELDS it lacks. Without them the
// sales service's write of a logged call fails after its history entry is
// already in, and a retry repeats the entry.
@Injectable()
export class SalesFieldsService {
  private readonly logger = new Logger(SalesFieldsService.name);

  constructor(
    private readonly fieldMetadataService: FieldMetadataService,
    private readonly workspaceCacheService: WorkspaceCacheService,
  ) {}

  // Idempotent. A field that is there is a person's to rename or hide: only
  // select values it lacks are added, after its own. One of another type
  // holds somebody's data, so it is reported and never changed.
  async ensureForWorkspace(
    workspaceId: string,
    wantedFields: WantedFields = SALES_FIELDS,
  ): Promise<void> {
    const { flatObjectMetadataMaps, flatFieldMetadataMaps } =
      await this.workspaceCacheService.getOrRecompute(workspaceId, [
        'flatObjectMetadataMaps',
        'flatFieldMetadataMaps',
      ]);
    const existingFields = Object.values(
      flatFieldMetadataMaps.byUniversalIdentifier,
    ).filter(isDefined);
    const missing: Omit<CreateFieldInput, 'workspaceId'>[] = [];
    let extended = 0;

    for (const objectName of ['company', 'person', 'opportunity'] as const) {
      const wanted = wantedFields[objectName];

      if (!isDefined(wanted)) {
        continue;
      }

      const objectMetadata =
        findFlatEntityByUniversalIdentifier<FlatObjectMetadata>({
          flatEntityMaps: flatObjectMetadataMaps,
          universalIdentifier: STANDARD_OBJECTS[objectName].universalIdentifier,
        });

      if (!isDefined(objectMetadata)) {
        throw new Error(`Workspace ${workspaceId} has no ${objectName} object`);
      }

      for (const { options, ...field } of wanted) {
        const existing = existingFields.find(
          ({ name, objectMetadataId }) =>
            name === field.name && objectMetadataId === objectMetadata.id,
        );

        if (!isDefined(existing)) {
          missing.push({
            ...field,
            objectMetadataId: objectMetadata.id,
            isNullable: true,
            ...(isDefined(options)
              ? {
                  options: options.map((option, position) => ({
                    ...option,
                    id: v4(),
                    position,
                  })),
                }
              : {}),
          });
        } else if (existing.type !== field.type) {
          this.logger.error(
            `Workspace ${workspaceId}: ${objectName}.${field.name} is ${existing.type}, not ${field.type}; left as it is, and sales writes to it will fail`,
          );
        } else if (
          isDefined(options) &&
          (await this.addOptions(workspaceId, existing, options))
        ) {
          extended += 1;
        }
      }
    }

    // One migration: all of them, or none.
    await this.fieldMetadataService.createManyFields({
      workspaceId,
      createFieldInputs: missing,
    });

    this.logger.log(
      `Sales fields of workspace ${workspaceId}: ${missing.length} added, ${extended} given missing values`,
    );
  }

  private async addOptions(
    workspaceId: string,
    field: FlatFieldMetadata,
    wanted: NonNullable<SalesField['options']>,
  ): Promise<boolean> {
    if (!isFlatFieldMetadataOfType(field, FieldMetadataType.SELECT)) {
      return false;
    }

    const options = field.options ?? [];
    const values = new Set(options.map(({ value }) => value));
    const lastPosition = Math.max(
      -1,
      ...options.map(({ position }) => position),
    );
    const added = wanted
      .filter(({ value }) => !values.has(value))
      .map((option, index) => ({
        ...option,
        id: v4(),
        position: lastPosition + 1 + index,
      }));

    if (added.length === 0) {
      return false;
    }

    await this.fieldMetadataService.updateOneField({
      workspaceId,
      updateFieldInput: { id: field.id, options: [...options, ...added] },
    });

    return true;
  }
}
