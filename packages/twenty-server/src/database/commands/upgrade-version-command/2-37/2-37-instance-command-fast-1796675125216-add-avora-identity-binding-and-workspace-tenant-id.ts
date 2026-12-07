import { type QueryRunner } from 'typeorm';

import { RegisteredInstanceCommand } from 'src/engine/core-modules/upgrade/decorators/registered-instance-command.decorator';
import { type FastInstanceCommand } from 'src/engine/core-modules/upgrade/interfaces/fast-instance-command.interface';

// Added by this distribution (not upstream): the tenant a workspace serves,
// and the binding of identity-provider accounts to users. Expand-only: every
// statement adds and none rewrites existing rows.
@RegisteredInstanceCommand('2.37.0', 1796675125216)
export class AddAvoraIdentityBindingAndWorkspaceTenantIdFastInstanceCommand
  implements FastInstanceCommand
{
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "core"."workspace" ADD COLUMN IF NOT EXISTS "tenantId" uuid`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_WORKSPACE_TENANT_ID_UNIQUE"
        ON "core"."workspace" ("tenantId")
        WHERE "deletedAt" IS NULL AND "tenantId" IS NOT NULL`,
    );

    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "core"."avoraIdentityBinding" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "issuer" text NOT NULL,
        "subject" text NOT NULL,
        "userId" uuid NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_avoraIdentityBinding_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_AVORA_IDENTITY_BINDING_USER_ID" FOREIGN KEY ("userId")
          REFERENCES "core"."user"("id") ON DELETE CASCADE
      )`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_AVORA_IDENTITY_BINDING_ISSUER_SUBJECT_UNIQUE"
        ON "core"."avoraIdentityBinding" ("issuer", "subject")`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_AVORA_IDENTITY_BINDING_USER_ID_UNIQUE"
        ON "core"."avoraIdentityBinding" ("userId")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS "core"."avoraIdentityBinding"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "core"."IDX_WORKSPACE_TENANT_ID_UNIQUE"`,
    );
    await queryRunner.query(
      `ALTER TABLE "core"."workspace" DROP COLUMN IF EXISTS "tenantId"`,
    );
  }
}
