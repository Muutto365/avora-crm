import { Logger } from '@nestjs/common';

import { STANDARD_OBJECTS } from 'twenty-shared/metadata';
import { FieldMetadataType } from 'twenty-shared/types';

import {
  PARTNER_REQUEST_FIELDS,
  SALES_FIELDS,
  SalesFieldsService,
} from 'src/engine/avora/provisioning/sales-fields.service';

const WORKSPACE_ID = '20202020-1111-4222-8333-444455556666';
const COMPANY_ID = 'company-object';
const PERSON_ID = 'person-object';
const OPPORTUNITY_ID = 'opportunity-object';

type Option = { id?: string; value: string; label: string; position: number };
type StoredField = {
  id: string;
  name: string;
  type: FieldMetadataType;
  objectMetadataId: string;
  isUnique?: boolean;
  options?: Option[] | null;
};

// A workspace in memory: its two objects and their fields.
const setUp = (initial: StoredField[] = []) => {
  const fields = [...initial];
  const createManyFields = jest.fn(
    async ({
      createFieldInputs,
    }: {
      createFieldInputs: Omit<StoredField, 'id'>[];
    }) => {
      fields.push(
        ...createFieldInputs.map((input, index) => ({
          ...input,
          id: `created-${fields.length + index}`,
        })),
      );
    },
  );
  const updateOneField = jest.fn(
    async ({
      updateFieldInput: { id, options },
    }: {
      updateFieldInput: { id: string; options: Option[] };
    }) => {
      const index = fields.findIndex((field) => field.id === id);

      fields[index] = { ...fields[index], options };
    },
  );
  const service = new SalesFieldsService(
    { createManyFields, updateOneField } as never,
    {
      getOrRecompute: jest.fn(async () => ({
        flatObjectMetadataMaps: {
          byUniversalIdentifier: {
            [STANDARD_OBJECTS.company.universalIdentifier]: { id: COMPANY_ID },
            [STANDARD_OBJECTS.person.universalIdentifier]: { id: PERSON_ID },
            [STANDARD_OBJECTS.opportunity.universalIdentifier]: { id: OPPORTUNITY_ID },
          },
        },
        flatFieldMetadataMaps: {
          byUniversalIdentifier: Object.fromEntries(
            fields.map((field) => [field.id, field]),
          ),
        },
      })),
    } as never,
  );

  return {
    ensure: (wanted?: typeof PARTNER_REQUEST_FIELDS) =>
      service.ensureForWorkspace(WORKSPACE_ID, wanted),
    field: (objectMetadataId: string, name: string) =>
      fields.filter(
        (field) =>
          field.objectMetadataId === objectMetadataId && field.name === name,
      ),
    fields,
    createManyFields,
    updateOneField,
  };
};

describe('SalesFieldsService', () => {
  it('adds every field the sales service writes, on its own object', async () => {
    const { ensure, field, fields } = setUp();

    await ensure();

    expect(fields).toHaveLength(
      SALES_FIELDS.company.length + SALES_FIELDS.person.length,
    );
    expect(field(COMPANY_ID, 'lastContactedAt')).toHaveLength(1);
    expect(field(PERSON_ID, 'lastContactedAt')).toHaveLength(1);
    expect(field(COMPANY_ID, 'sidosActorId')[0].isUnique).toBe(true);
    expect(field(PERSON_ID, 'doNotContact')).toEqual([
      expect.objectContaining({ type: FieldMetadataType.BOOLEAN, defaultValue: false }),
    ]);
    expect(
      field(COMPANY_ID, 'prospectStage')[0].options?.map(({ value }) => value),
    ).toEqual([
      'NEW',
      'CONTACTED',
      'QUALIFIED',
      'CUSTOMER',
      'DISQUALIFIED',
      'DO_NOT_CONTACT',
    ]);
  });

  it('adds the field of partner requests only when asked for it', async () => {
    const { ensure, field, fields } = setUp();

    await ensure();
    expect(field(OPPORTUNITY_ID, 'partnerRequest')).toEqual([]);

    const before = fields.length;

    await ensure(PARTNER_REQUEST_FIELDS);
    await ensure(PARTNER_REQUEST_FIELDS);
    expect(fields).toHaveLength(before + 1);
    expect(field(OPPORTUNITY_ID, 'partnerRequest')).toEqual([
      expect.objectContaining({
        type: FieldMetadataType.BOOLEAN,
        defaultValue: false,
        isUIEditable: false,
      }),
    ]);
  });

  it('changes nothing the second time', async () => {
    const { ensure, createManyFields, updateOneField, fields } = setUp();

    await ensure();
    const afterFirst = [...fields];

    await ensure();

    expect(fields).toEqual(afterFirst);
    expect(createManyFields).toHaveBeenLastCalledWith({
      workspaceId: WORKSPACE_ID,
      createFieldInputs: [],
    });
    expect(updateOneField).not.toHaveBeenCalled();
  });

  it("is not satisfied by another object's field of the same name", async () => {
    const { ensure, field } = setUp([
      {
        id: 'own',
        name: 'lastContactedAt',
        type: FieldMetadataType.DATE_TIME,
        objectMetadataId: PERSON_ID,
      },
    ]);

    await ensure();

    expect(field(COMPANY_ID, 'lastContactedAt')).toHaveLength(1);
    expect(field(PERSON_ID, 'lastContactedAt')).toEqual([
      expect.objectContaining({ id: 'own' }),
    ]);
  });

  it("adds missing values after a person's own, which stay as they are", async () => {
    const own = [
      { id: 'a', value: 'CONTACTED', label: 'Reached', position: 0 },
      { id: 'b', value: 'PARKED', label: 'Parked', position: 1 },
    ];
    const { ensure, field } = setUp([
      {
        id: 'stage',
        name: 'prospectStage',
        type: FieldMetadataType.SELECT,
        objectMetadataId: COMPANY_ID,
        options: own,
      },
    ]);

    await ensure();

    const options = field(COMPANY_ID, 'prospectStage')[0].options ?? [];

    expect(options.slice(0, 2)).toEqual(own);
    expect(options.slice(2).map(({ value }) => value)).toEqual([
      'NEW',
      'QUALIFIED',
      'CUSTOMER',
      'DISQUALIFIED',
      'DO_NOT_CONTACT',
    ]);
    expect(options.map(({ position }) => position)).toEqual([
      0, 1, 2, 3, 4, 5, 6,
    ]);
  });

  it('leaves a field of another type alone, says so, and adds the rest', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { ensure, field, updateOneField } = setUp([
      {
        id: 'text',
        name: 'source',
        type: FieldMetadataType.TEXT,
        objectMetadataId: COMPANY_ID,
      },
    ]);

    await ensure();

    expect(field(COMPANY_ID, 'source')).toEqual([
      expect.objectContaining({ id: 'text', type: FieldMetadataType.TEXT }),
    ]);
    expect(updateOneField).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('company.source is TEXT'),
    );
    expect(field(COMPANY_ID, 'prospectStage')).toHaveLength(1);
    error.mockRestore();
  });
});
