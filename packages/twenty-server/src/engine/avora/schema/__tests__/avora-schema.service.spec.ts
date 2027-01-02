import {
  createTestDatabase,
  describeWithDatabase,
  type TestDatabase,
} from 'src/engine/avora/commercial-state/__tests__/commercial-state-database-for-spec';
import { AvoraSchemaService } from 'src/engine/avora/schema/avora-schema.service';
import { AVORA_SCHEMA_STEPS } from 'src/engine/avora/schema/avora-schema-steps';
import { type TwentyConfigService } from 'src/engine/core-modules/twenty-config/twenty-config.service';

describeWithDatabase('AvoraSchemaService', () => {
  let database: TestDatabase;
  let service: AvoraSchemaService;

  const ledger = (): Promise<Record<string, unknown>[]> =>
    database.dataSource.query('SELECT * FROM "core"."upgradeMigration" ORDER BY "name"');

  beforeAll(async () => {
    jest.useRealTimers();
    database = await createTestDatabase();
    // As upstream's own migration makes it.
    await database.dataSource.query(
      `CREATE TABLE "core"."upgradeMigration" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
        "name" varchar NOT NULL,
        "status" varchar NOT NULL,
        "attempt" integer NOT NULL DEFAULT 1,
        "executedByVersion" varchar NOT NULL,
        "errorMessage" text,
        "isInitial" boolean NOT NULL DEFAULT false,
        "workspaceId" uuid,
        "createdAt" timestamptz NOT NULL DEFAULT now()
      )`,
    );
    service = new AvoraSchemaService(database.dataSource, {
      get: () => 'test',
    } as unknown as TwentyConfigService);
  }, 60_000);

  afterAll(async () => {
    await database?.drop();
  }, 60_000);

  it('applies each step once, also when two upgrades run at the same time', async () => {
    const up = AVORA_SCHEMA_STEPS.map(({ command }) => jest.spyOn(command, 'up'));

    await Promise.all([service.apply(), service.apply()]);
    await service.apply();

    for (const step of up) {
      expect(step).toHaveBeenCalledTimes(1);
      step.mockRestore();
    }

    expect(await ledger()).toMatchObject(
      AVORA_SCHEMA_STEPS.map(({ name }) => ({
        name,
        status: 'completed',
        // What no cursor of the release's own sequence reads.
        isInitial: true,
        workspaceId: null,
      })),
    );
  });

  it('records nothing of a step that fails', async () => {
    await database.dataSource.query('DELETE FROM "core"."upgradeMigration"');

    const up = jest
      .spyOn(AVORA_SCHEMA_STEPS[1].command, 'up')
      .mockRejectedValue(new Error('no'));

    await expect(service.apply()).rejects.toThrow('no');
    up.mockRestore();
    expect(await ledger()).toMatchObject([{ name: AVORA_SCHEMA_STEPS[0].name }]);
  });
});
