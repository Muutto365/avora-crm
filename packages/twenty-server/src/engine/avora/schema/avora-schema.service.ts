import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';

import { DataSource } from 'typeorm';

import { AVORA_SCHEMA_STEPS } from 'src/engine/avora/schema/avora-schema-steps';
import { TwentyConfigService } from 'src/engine/core-modules/twenty-config/twenty-config.service';

const LOCK_NAME = 'avora-schema';

// This distribution's own tables, outside upstream's upgrade sequence. That
// sequence resumes after the last step a database has attempted, so a step
// added to a release already applied would never run; and an image that does
// not know the last step refuses to upgrade at all, which a rollback needs.
//
// A step is recorded in upstream's ledger as an initial row of no workspace:
// the name is then taken once, and no cursor ever reads it.
@Injectable()
export class AvoraSchemaService {
  private readonly logger = new Logger(AvoraSchemaService.name);

  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly twentyConfigService: TwentyConfigService,
  ) {}

  async apply(): Promise<void> {
    const executedByVersion = this.twentyConfigService.get('APP_VERSION') ?? 'unknown';

    for (const { name, command } of AVORA_SCHEMA_STEPS) {
      const isApplied = await this.dataSource.transaction(async ({ queryRunner }) => {
        if (queryRunner === undefined) {
          throw new Error('A transaction without its connection');
        }

        await queryRunner.query('SELECT pg_advisory_xact_lock(hashtext($1))', [LOCK_NAME]);

        const recorded: unknown[] = await queryRunner.query(
          `SELECT 1 FROM "core"."upgradeMigration"
            WHERE "name" = $1 AND "workspaceId" IS NULL AND "status" = 'completed'`,
          [name],
        );

        if (recorded.length > 0) {
          return false;
        }

        await command.up(queryRunner);
        await queryRunner.query(
          `INSERT INTO "core"."upgradeMigration"
            ("name", "status", "attempt", "executedByVersion", "isInitial")
            VALUES ($1, 'completed', 1, $2, true)`,
          [name, executedByVersion],
        );

        return true;
      });

      this.logger.log(`${name} ${isApplied ? 'applied' : 'already applied, skipping'}`);
    }
  }
}
