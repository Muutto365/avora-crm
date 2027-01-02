// The closed sets of the sales funnel contract. "Unknown" is a value of its
// own; nothing here defaults to a yes.
export const COMMERCIAL_INTENTS = [
  'unknown',
  'interested',
  'comparing',
  'undecided',
  'not_interested',
] as const;

export type CommercialIntent = (typeof COMMERCIAL_INTENTS)[number];

export const COMMERCIAL_RESOLUTIONS = [
  'unanswered',
  'awaiting_customer',
  'awaiting_us',
  'resolved_no_reminder',
  'independent_decision',
  'declined',
] as const;

export type CommercialResolution = (typeof COMMERCIAL_RESOLUTIONS)[number];

// From the loosest to the strictest. More than one can hold at once.
// no_automated leaves a person free to call or write.
export const CONTACT_RESTRICTIONS = [
  'no_calls',
  'sms_only',
  'no_automated',
  'no_contact',
] as const;

export type ContactRestriction = (typeof CONTACT_RESTRICTIONS)[number];

export const UNTIL_REASONS = ['keys', 'date', 'other'] as const;

export type UntilReason = (typeof UNTIL_REASONS)[number];

export const OBSERVATION_TOOLS = [
  'record_intent',
  'record_objection',
  'record_blocker',
  'record_contact_preference',
  'record_requested_time',
  'record_competitor',
  'record_outcome',
] as const;

export type ObservationTool = (typeof OBSERVATION_TOOLS)[number];

export type ChangeKind =
  | ObservationTool
  | 'set_intent'
  | 'set_resolution'
  | 'add_contact_restriction'
  | 'remove_contact_restriction'
  | 'set_promise'
  | 'retract'
  | 'claim'
  | 'release'
  | 'reopen'
  | 'reply_received'
  | 'opted_out';

// What a person may take back beside an observation: what people said in its
// place, and what this server concluded from an answer.
export const RETRACTABLE_KINDS: readonly ChangeKind[] = [
  'set_intent',
  'set_resolution',
  'add_contact_restriction',
  'remove_contact_restriction',
  'set_promise',
  'reply_received',
  'opted_out',
];

export const isObservationTool = (value: string): value is ObservationTool =>
  (OBSERVATION_TOOLS as readonly string[]).includes(value);

// One thing that was said, decided or done, before it is recorded.
export type CommercialChange = {
  idempotencyKey: string;
  kind: ChangeKind;
  code: string | null;
  until: string | null;
  untilReason: UntilReason | null;
  taskRef: string | null;
  actor: string;
  occurredAt: Date;
  sourceRef: string | null;
  sourceTurn: number | null;
  spanStart: number | null;
  spanEnd: number | null;
  revision: string | null;
  supersedesId: string | null;
};

export const withoutSource = {
  sourceRef: null,
  sourceTurn: null,
  spanStart: null,
  spanEnd: null,
  revision: null,
} as const;

export type Ownership =
  | { type: 'none'; subject: null; claimed_at: null }
  | { type: 'human'; subject: string; claimed_at: string };

// Everything a decision about contacting the customer may look at. The digest
// covers every key of it.
export type DecisionInputs = {
  schema_version: 1;
  opportunity: string;
  version: number;
  stage: string | null;
  owner_id: string | null;
  deleted: boolean;
  intent: CommercialIntent;
  resolution: CommercialResolution;
  resolution_until: string | null;
  resolution_until_reason: UntilReason | null;
  ownership: Ownership;
  // Every one that holds, or "none" alone: never empty.
  contact_restriction: ContactRestriction[] | ['none'];
  // An answer that may be an opt-out, or may be another sale's, which a person
  // has not settled yet.
  needs_person: boolean;
  // An answer no person has settled yet, whatever has been read from it.
  reply_unsettled: boolean;
  // As the booking service said; a sale it has not told of is none.
  partner_request: boolean;
  // null: there is no contact record to ask, or it has no such field.
  do_not_contact: boolean | null;
  promise_ref: string | null;
};

export type CommercialStateSnapshot = DecisionInputs & {
  digest: string;
  evidence_refs: string[];
};
