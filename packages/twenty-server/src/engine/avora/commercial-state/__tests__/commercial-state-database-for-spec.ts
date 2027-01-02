import { randomUUID } from 'crypto';

import { DataSource, type DataSourceOptions } from 'typeorm';

import { AddAvoraOpportunityCommercialStateFastInstanceCommand } from 'src/database/commands/upgrade-version-command/2-37/2-37-instance-command-fast-1798888781609-add-avora-opportunity-commercial-state';
import { AddAvoraSalesExperimentsAndDecisionsFastInstanceCommand } from 'src/database/commands/upgrade-version-command/2-37/2-37-instance-command-fast-1798891638060-add-avora-sales-experiments-and-decisions';

const DATABASE_URL = process.env.PG_DATABASE_URL;

// These specs need a real Postgres. Without one they are skipped on a
// developer's machine, and fail on CI: skipped there, nobody would notice.
export const describeWithDatabase =
  DATABASE_URL !== undefined || process.env.CI === 'true'
    ? describe
    : describe.skip;

const MAXIMUM_CONNECTIONS = 24;

export type TestDatabase = { dataSource: DataSource; drop: () => Promise<void> };

// A database of its own, holding only what the migration under test creates.
export const createTestDatabase = async (
  entities: NonNullable<DataSourceOptions['entities']> = [],
): Promise<TestDatabase> => {
  if (DATABASE_URL === undefined) {
    throw new Error('PG_DATABASE_URL is required on CI');
  }

  const name = `avora_test_${randomUUID().replace(/-/g, '')}`;
  const admin = new DataSource({ type: 'postgres', url: DATABASE_URL });

  await admin.initialize();
  await admin.query(`CREATE DATABASE "${name}"`);

  const url = new URL(DATABASE_URL);

  url.pathname = `/${name}`;

  const dataSource = new DataSource({
    type: 'postgres',
    url: url.toString(),
    poolSize: MAXIMUM_CONNECTIONS,
    entities,
  });

  await dataSource.initialize();
  await dataSource.query('CREATE SCHEMA "core"');

  return {
    dataSource,
    drop: async () => {
      await dataSource.destroy();
      await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
      await admin.destroy();
    },
  };
};

export const migrate = async (
  dataSource: DataSource,
  direction: 'up' | 'down' = 'up',
): Promise<void> => {
  const queryRunner = dataSource.createQueryRunner();

  try {
    const commands = [
      new AddAvoraOpportunityCommercialStateFastInstanceCommand(),
      new AddAvoraSalesExperimentsAndDecisionsFastInstanceCommand(),
    ];

    for (const command of direction === 'up' ? commands : commands.reverse()) {
      await command[direction](queryRunner);
    }
  } finally {
    await queryRunner.release();
  }
};
