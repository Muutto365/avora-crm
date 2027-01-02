import { type QueryRunner } from 'typeorm';

import { type FastInstanceCommand } from 'src/engine/core-modules/upgrade/interfaces/fast-instance-command.interface';

// What is known of a sale beside its record, and the append-only history it is
// derived from. Expand-only: three new tables, no existing one is touched, so an
// older server runs on it.
//
// No column may hold a customer's words: codes, references, offsets and dates
// only, and the checks hold that line. Nor a hash of them: an answer of one
// word can be guessed from its hash.
//
// No foreign key to core.workspace: a key to an existing table would bind the
// previous release's deletes. The server clears a deleted workspace's rows.
export class OpportunityCommercialStateSchema implements FastInstanceCommand {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "core"."avoraOpportunityCommercialState" (
        "workspaceId" uuid NOT NULL,
        "opportunityId" uuid NOT NULL,
        "version" bigint NOT NULL DEFAULT 0,
        "intent" text NOT NULL DEFAULT 'unknown',
        "resolution" text NOT NULL DEFAULT 'unanswered',
        "resolutionUntil" date,
        "resolutionUntilReason" text,
        "contactRestrictions" text[] NOT NULL DEFAULT '{}',
        "needsPerson" boolean NOT NULL DEFAULT false,
        "replyUnsettled" boolean NOT NULL DEFAULT false,
        "promiseTaskRef" text,
        "claimedBySubject" text,
        "claimedAt" TIMESTAMP WITH TIME ZONE,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_avoraOpportunityCommercialState"
          PRIMARY KEY ("workspaceId", "opportunityId"),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_STATE_VERSION" CHECK ("version" >= 0),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_STATE_INTENT" CHECK (
          "intent" IN ('unknown', 'interested', 'comparing', 'undecided', 'not_interested')
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_STATE_RESOLUTION" CHECK (
          "resolution" IN ('unanswered', 'awaiting_customer', 'awaiting_us',
            'resolved_no_reminder', 'independent_decision', 'declined')
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_STATE_UNTIL_REASON" CHECK (
          "resolutionUntilReason" IS NULL OR (
            "resolutionUntil" IS NOT NULL
            AND "resolutionUntilReason" IN ('keys', 'date', 'other')
          )
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_STATE_RESTRICTION" CHECK (
          "contactRestrictions" <@ ARRAY['no_calls', 'sms_only', 'no_automated', 'no_contact']
          AND array_position("contactRestrictions", NULL) IS NULL
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_STATE_PROMISE" CHECK (
          "promiseTaskRef" IS NULL
          OR "promiseTaskRef" ~ '^[a-z][a-z0-9-]*:[0-9a-f-]{36}:[a-z][a-z0-9_]*/[A-Za-z0-9._/-]{1,200}$'
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_STATE_CLAIM" CHECK (
          ("claimedBySubject" IS NULL) = ("claimedAt" IS NULL)
          AND ("claimedBySubject" IS NULL OR "claimedBySubject" ~ '^[A-Za-z0-9-]{1,64}$')
        )
      )`,
    );

    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "core"."avoraOpportunityCommercialChange" (
        "id" uuid NOT NULL,
        "workspaceId" uuid NOT NULL,
        "opportunityId" uuid NOT NULL,
        "idempotencyKey" text NOT NULL,
        "resultingVersion" bigint NOT NULL,
        "kind" text NOT NULL,
        "code" text,
        "until" date,
        "untilReason" text,
        "taskRef" text,
        "actor" text NOT NULL,
        "occurredAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "recordedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "sourceRef" text,
        "sourceTurn" integer,
        "spanStart" integer,
        "spanEnd" integer,
        "revision" text,
        "supersedesId" uuid,
        CONSTRAINT "PK_avoraOpportunityCommercialChange_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_AVORA_COMMERCIAL_CHANGE_IDEMPOTENCY"
          UNIQUE ("workspaceId", "idempotencyKey"),
        CONSTRAINT "UQ_AVORA_COMMERCIAL_CHANGE_OPPORTUNITY"
          UNIQUE ("workspaceId", "opportunityId", "id"),
        CONSTRAINT "FK_AVORA_COMMERCIAL_CHANGE_STATE"
          FOREIGN KEY ("workspaceId", "opportunityId")
          REFERENCES "core"."avoraOpportunityCommercialState" ("workspaceId", "opportunityId")
          ON DELETE CASCADE,
        CONSTRAINT "FK_AVORA_COMMERCIAL_CHANGE_SUPERSEDES"
          FOREIGN KEY ("workspaceId", "opportunityId", "supersedesId")
          REFERENCES "core"."avoraOpportunityCommercialChange" ("workspaceId", "opportunityId", "id"),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_CHANGE_KEY" CHECK (
          "idempotencyKey" ~ '^[A-Za-z0-9._:-]{1,200}$'
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_CHANGE_VERSION" CHECK ("resultingVersion" > 0),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_CHANGE_KIND" CHECK (
          "kind" IN ('record_intent', 'record_objection', 'record_blocker',
            'record_contact_preference', 'record_requested_time', 'record_competitor',
            'record_outcome', 'set_intent', 'set_resolution',
            'add_contact_restriction', 'remove_contact_restriction', 'set_promise',
            'retract', 'claim', 'release', 'reopen',
            'reply_received', 'opted_out')
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_CHANGE_CODE" CHECK (
          CASE "kind"
            WHEN 'record_intent' THEN "code" IS NOT NULL
              AND "code" IN ('interested', 'comparing', 'undecided', 'not_interested')
            WHEN 'set_intent' THEN "code" IS NOT NULL
              AND "code" IN ('unknown', 'interested', 'comparing', 'undecided', 'not_interested')
            WHEN 'record_objection' THEN "code" IS NOT NULL
              AND "code" IN ('price', 'timing', 'trust', 'scope', 'competitor', 'other')
            WHEN 'record_blocker' THEN "code" IS NOT NULL
              AND "code" IN ('keys', 'date_uncertain', 'inventory', 'access', 'other')
            WHEN 'record_contact_preference' THEN "code" IS NOT NULL
              AND "code" IN ('sms_only', 'no_calls', 'call_me', 'no_contact')
            WHEN 'record_outcome' THEN "code" IS NOT NULL
              AND "code" IN ('awaiting_customer', 'awaiting_us', 'resolved_no_reminder',
                'independent_decision', 'declined')
            WHEN 'set_resolution' THEN "code" IS NOT NULL
              AND "code" IN ('unanswered', 'awaiting_customer', 'awaiting_us',
                'resolved_no_reminder', 'independent_decision', 'declined')
            WHEN 'add_contact_restriction' THEN "code" IS NOT NULL
              AND "code" IN ('no_calls', 'sms_only', 'no_automated', 'no_contact')
            WHEN 'remove_contact_restriction' THEN "code" IS NOT NULL
              AND "code" IN ('no_calls', 'sms_only', 'no_automated', 'no_contact')
            WHEN 'reply_received' THEN "code" IS NULL
              OR "code" IN ('possible_opt_out', 'ambiguous')
            ELSE "code" IS NULL
          END
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_CHANGE_UNTIL_REASON" CHECK (
          "untilReason" IS NULL OR (
            "until" IS NOT NULL AND "untilReason" IN ('keys', 'date', 'other')
          )
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_CHANGE_TASK" CHECK (
          "taskRef" IS NULL
          OR "taskRef" ~ '^[a-z][a-z0-9-]*:[0-9a-f-]{36}:[a-z][a-z0-9_]*/[A-Za-z0-9._/-]{1,200}$'
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_CHANGE_ACTOR" CHECK (
          "actor" ~ '^(human|agent|system):[A-Za-z0-9._/-]{1,200}$'
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_CHANGE_SOURCE" CHECK (
          "sourceRef" IS NULL
          OR "sourceRef" ~ '^[a-z][a-z0-9-]{0,62}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[a-z][a-z0-9_]{0,62}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_CHANGE_TURN" CHECK (
          "sourceTurn" IS NULL OR "sourceTurn" >= 0
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_CHANGE_SPAN" CHECK (
          ("spanStart" IS NULL AND "spanEnd" IS NULL)
          OR ("spanStart" IS NOT NULL AND "spanEnd" IS NOT NULL
            AND "spanStart" >= 0 AND "spanEnd" > "spanStart")
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_CHANGE_REVISION" CHECK (
          "revision" IS NULL OR "revision" ~ '^[A-Za-z0-9._:+/-]{1,200}$'
        ),
        CONSTRAINT "CHK_AVORA_COMMERCIAL_CHANGE_EVIDENCE" CHECK (
          "kind" NOT LIKE 'record\\_%' OR (
            "sourceRef" IS NOT NULL
            AND "spanStart" IS NOT NULL AND "revision" IS NOT NULL
          )
        )
      )`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_AVORA_COMMERCIAL_CHANGE_SUPERSEDES"
        ON "core"."avoraOpportunityCommercialChange" ("workspaceId", "opportunityId", "supersedesId")
        WHERE "supersedesId" IS NOT NULL`,
    );

    // An event of the sale that arrives after its erasure must not start it
    // over. The id alone says nothing of the customer.
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "core"."avoraErasedOpportunity" (
        "workspaceId" uuid NOT NULL,
        "opportunityId" uuid NOT NULL,
        "erasedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_avoraErasedOpportunity" PRIMARY KEY ("workspaceId", "opportunityId")
      )`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "core"."avoraErasedOpportunity"`);
    await queryRunner.query(
      `DROP TABLE IF EXISTS "core"."avoraOpportunityCommercialChange"`,
    );
    await queryRunner.query(
      `DROP TABLE IF EXISTS "core"."avoraOpportunityCommercialState"`,
    );
  }
}
