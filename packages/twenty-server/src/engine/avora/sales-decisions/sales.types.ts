import { type CommercialStateSnapshot } from 'src/engine/avora/commercial-state/commercial-state.types';

export const MESSAGE_KINDS = ['scout_sms', 'lead_followup_email'] as const;

export type MessageKind = (typeof MESSAGE_KINDS)[number];

export type DecisionAction = 'SEND' | 'SUBSTITUTE' | 'DEFER' | 'SUPPRESS' | 'CANCEL';

// Of the platform's closed set, the ones this server can know. Contact hours
// are for the service that sends.
export type DecisionReason =
  | 'eligible'
  | 'kill_switch'
  | 'partner'
  | 'booked'
  | 'closed'
  | 'lost'
  | 'do_not_contact'
  | 'opted_out'
  | 'contact_restricted'
  | 'human_claimed'
  | 'promised_callback'
  | 'awaiting_us'
  | 'resolved'
  | 'wait_until'
  | 'expired'
  | 'state_unavailable'
  | 'erased';

// Why a sale is in no group.
export type AssignmentRefusal =
  | 'not_enrolling'
  | 'already_contacted'
  | 'control_elsewhere'
  | 'erased';

export const OUTCOME_STATUSES = ['sent', 'not_sent', 'unknown'] as const;

export type OutcomeStatus = (typeof OUTCOME_STATUSES)[number];

export type Arm = 'control' | 'treatment';

export type Verdict = {
  action: DecisionAction;
  reason: DecisionReason;
  templateVariant: string | null;
  notBefore: Date | null;
};

export type EarlierMessage = {
  // An answer to send, whose outcome nobody has reported and which has not
  // expired: it may be on its way.
  inFlightUntil: Date | null;
  hasBeenSent: boolean;
  // It went, or it did not: the sender could not tell.
  isOutcomeUnknown: boolean;
};

export type DispatchInputs = {
  kind: MessageKind;
  now: Date;
  // When the message stops being worth sending.
  expiresAt: Date;
  isSendingEnabled: boolean;
  state: CommercialStateSnapshot;
  earlier: EarlierMessage;
  // The group of the experiment on this kind of message, if the sale is in one.
  assignment: { arm: Arm; variant: string | null } | null;
};
