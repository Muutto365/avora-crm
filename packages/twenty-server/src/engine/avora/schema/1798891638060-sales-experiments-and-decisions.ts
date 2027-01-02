import { type QueryRunner } from 'typeorm';

import { type FastInstanceCommand } from 'src/engine/core-modules/upgrade/interfaces/fast-instance-command.interface';

// Which experiment group a sale is in, and the log of every decision on
// contacting its customer. Expand-only: four new tables, no existing one is
// touched, so an older server runs on it.
//
// Every row of a sale hangs on its state row and goes with it. As there, no
// column may hold a customer's words, and the checks hold that line.
export class SalesExperimentsAndDecisionsSchema implements FastInstanceCommand {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "core"."avoraSalesExperiment" (
        "workspaceId" uuid NOT NULL,
        "key" text NOT NULL,
        "version" integer NOT NULL,
        "messageKind" text NOT NULL,
        "controlProbability" numeric(5, 4) NOT NULL,
        "variants" text[] NOT NULL,
        "policyVersion" text NOT NULL,
        "enrolling" boolean NOT NULL DEFAULT false,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_avoraSalesExperiment" PRIMARY KEY ("workspaceId", "key", "version"),
        CONSTRAINT "CHK_AVORA_SALES_EXPERIMENT_KEY" CHECK ("key" ~ '^[a-z][a-z0-9_]{0,63}$'),
        CONSTRAINT "CHK_AVORA_SALES_EXPERIMENT_VERSION" CHECK ("version" > 0),
        CONSTRAINT "CHK_AVORA_SALES_EXPERIMENT_KIND" CHECK (
          "messageKind" IN ('scout_sms', 'lead_followup_email')
        ),
        CONSTRAINT "CHK_AVORA_SALES_EXPERIMENT_CONTROL" CHECK (
          "controlProbability" > 0 AND "controlProbability" < 1
        ),
        CONSTRAINT "CHK_AVORA_SALES_EXPERIMENT_VARIANTS" CHECK (
          cardinality("variants") BETWEEN 1 AND 8
          AND array_position("variants", NULL) IS NULL
          AND array_to_string("variants", ',') ~ '^[a-z0-9_.]{1,64}(,[a-z0-9_.]{1,64})*$'
        ),
        CONSTRAINT "CHK_AVORA_SALES_EXPERIMENT_POLICY" CHECK (
          "policyVersion" ~ '^[A-Za-z0-9._-]{1,64}$'
        )
      )`,
    );

    // Groups drawn under one definition and counted under another would spoil
    // the comparison: what changes is a new version. Nor is one deleted, to come
    // back with other content: only erasing its whole workspace, which names
    // itself for its own transaction, takes it along. Every version is about the
    // same kind of message: a group is found by the experiment's key.
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION "core"."avoraSalesExperimentIsFixed"() RETURNS trigger AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          IF current_setting('avora.erased_workspace', true)
              IS DISTINCT FROM OLD."workspaceId"::text THEN
            RAISE EXCEPTION 'a version of an experiment is fixed: it is not deleted'
              USING ERRCODE = 'restrict_violation';
          END IF;
          RETURN OLD;
        END IF;
        IF TG_OP = 'INSERT' THEN
          IF EXISTS (
            SELECT 1 FROM "core"."avoraSalesExperiment" other
            WHERE other."workspaceId" = NEW."workspaceId" AND other."key" = NEW."key"
              AND other."messageKind" <> NEW."messageKind"
          ) THEN
            RAISE EXCEPTION 'an experiment is about one kind of message: use another key'
              USING ERRCODE = 'restrict_violation';
          END IF;
          RETURN NEW;
        END IF;
        IF to_jsonb(NEW) - 'enrolling' IS DISTINCT FROM to_jsonb(OLD) - 'enrolling' THEN
          RAISE EXCEPTION 'a version of an experiment is fixed: define a new one'
            USING ERRCODE = 'restrict_violation';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE TRIGGER "TRG_AVORA_SALES_EXPERIMENT_FIXED"
        BEFORE INSERT OR UPDATE OR DELETE ON "core"."avoraSalesExperiment"
        FOR EACH ROW EXECUTE FUNCTION "core"."avoraSalesExperimentIsFixed"()`,
    );

    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "core"."avoraSalesAssignment" (
        "id" uuid NOT NULL,
        "workspaceId" uuid NOT NULL,
        "opportunityId" uuid NOT NULL,
        "experimentKey" text NOT NULL,
        "experimentVersion" integer NOT NULL,
        "arm" text NOT NULL,
        "variant" text,
        "probability" double precision NOT NULL,
        "occurredAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "assignedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_avoraSalesAssignment_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_AVORA_SALES_ASSIGNMENT_OPPORTUNITY"
          UNIQUE ("workspaceId", "opportunityId", "experimentKey"),
        CONSTRAINT "FK_AVORA_SALES_ASSIGNMENT_STATE"
          FOREIGN KEY ("workspaceId", "opportunityId")
          REFERENCES "core"."avoraOpportunityCommercialState" ("workspaceId", "opportunityId")
          ON DELETE CASCADE,
        CONSTRAINT "FK_AVORA_SALES_ASSIGNMENT_EXPERIMENT"
          FOREIGN KEY ("workspaceId", "experimentKey", "experimentVersion")
          REFERENCES "core"."avoraSalesExperiment" ("workspaceId", "key", "version"),
        CONSTRAINT "CHK_AVORA_SALES_ASSIGNMENT_ARM" CHECK (
          ("arm" = 'control' AND "variant" IS NULL)
          OR ("arm" = 'treatment' AND "variant" IS NOT NULL
            AND "variant" ~ '^[a-z0-9_.]{1,64}$')
        ),
        CONSTRAINT "CHK_AVORA_SALES_ASSIGNMENT_PROBABILITY" CHECK (
          "probability" > 0 AND "probability" < 1
        )
      )`,
    );

    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "core"."avoraSalesDecision" (
        "id" uuid NOT NULL,
        "workspaceId" uuid NOT NULL,
        "opportunityId" uuid NOT NULL,
        "idempotencyKey" text NOT NULL,
        "kind" text NOT NULL,
        "action" text NOT NULL,
        "reason" text NOT NULL,
        "policyVersion" text NOT NULL,
        "templateVariant" text,
        "notBefore" TIMESTAMP WITH TIME ZONE,
        "stateVersion" bigint NOT NULL,
        "digest" text NOT NULL,
        "actor" text NOT NULL,
        "occurredAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "decidedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        CONSTRAINT "PK_avoraSalesDecision_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_AVORA_SALES_DECISION_IDEMPOTENCY"
          UNIQUE ("workspaceId", "idempotencyKey"),
        CONSTRAINT "FK_AVORA_SALES_DECISION_STATE"
          FOREIGN KEY ("workspaceId", "opportunityId")
          REFERENCES "core"."avoraOpportunityCommercialState" ("workspaceId", "opportunityId")
          ON DELETE CASCADE,
        CONSTRAINT "CHK_AVORA_SALES_DECISION_KEY" CHECK (
          "idempotencyKey" ~ '^[A-Za-z0-9._:-]{1,200}$'
        ),
        CONSTRAINT "CHK_AVORA_SALES_DECISION_KIND" CHECK (
          "kind" IN ('scout_sms', 'lead_followup_email')
        ),
        CONSTRAINT "CHK_AVORA_SALES_DECISION_ACTION" CHECK (
          "action" IN ('SEND', 'SUBSTITUTE', 'DEFER', 'SUPPRESS', 'CANCEL')
        ),
        CONSTRAINT "CHK_AVORA_SALES_DECISION_REASON" CHECK ("reason" ~ '^[a-z_]{1,64}$'),
        CONSTRAINT "CHK_AVORA_SALES_DECISION_POLICY" CHECK (
          "policyVersion" ~ '^[A-Za-z0-9._-]{1,64}$'
        ),
        CONSTRAINT "CHK_AVORA_SALES_DECISION_TEMPLATE" CHECK (
          "templateVariant" IS NULL OR "templateVariant" ~ '^[a-z0-9_.]{1,64}$'
        ),
        CONSTRAINT "CHK_AVORA_SALES_DECISION_DEFER" CHECK (
          ("action" = 'DEFER') = ("notBefore" IS NOT NULL)
        ),
        CONSTRAINT "CHK_AVORA_SALES_DECISION_VERSION" CHECK ("stateVersion" >= 0),
        CONSTRAINT "CHK_AVORA_SALES_DECISION_DIGEST" CHECK ("digest" ~ '^[0-9a-f]{64}$'),
        CONSTRAINT "CHK_AVORA_SALES_DECISION_ACTOR" CHECK (
          "actor" ~ '^(human|agent|system):[A-Za-z0-9._/-]{1,200}$'
        )
      )`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_AVORA_SALES_DECISION_OPPORTUNITY"
        ON "core"."avoraSalesDecision" ("workspaceId", "opportunityId")`,
    );

    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "core"."avoraSalesDecisionOutcome" (
        "decisionId" uuid NOT NULL,
        "status" text NOT NULL,
        "messageRef" text,
        "occurredAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "deliveredAt" TIMESTAMP WITH TIME ZONE,
        "recordedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_avoraSalesDecisionOutcome" PRIMARY KEY ("decisionId"),
        CONSTRAINT "FK_AVORA_SALES_DECISION_OUTCOME_DECISION"
          FOREIGN KEY ("decisionId")
          REFERENCES "core"."avoraSalesDecision" ("id") ON DELETE CASCADE,
        CONSTRAINT "CHK_AVORA_SALES_DECISION_OUTCOME_STATUS" CHECK (
          "status" IN ('sent', 'not_sent', 'unknown')
        ),
        CONSTRAINT "CHK_AVORA_SALES_DECISION_OUTCOME_MESSAGE" CHECK (
          "messageRef" IS NULL
          OR "messageRef" ~ '^[a-z][a-z0-9-]{0,62}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:message/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        ),
        CONSTRAINT "CHK_AVORA_SALES_DECISION_OUTCOME_DELIVERED" CHECK (
          "deliveredAt" IS NULL OR "status" = 'sent'
        )
      )`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_AVORA_SALES_DECISION_OUTCOME_MESSAGE"
        ON "core"."avoraSalesDecisionOutcome" ("messageRef")
        WHERE "messageRef" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "core"."avoraSalesDecisionOutcome"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "core"."avoraSalesDecision"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "core"."avoraSalesAssignment"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "core"."avoraSalesExperiment"`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS "core"."avoraSalesExperimentIsFixed"()`);
  }
}
