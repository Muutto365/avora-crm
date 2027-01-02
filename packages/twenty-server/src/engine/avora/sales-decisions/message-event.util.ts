import { isDefined } from 'twenty-shared/utils';

import {
  BookingEventConfigError,
  type LeadReference,
  parseLeadReference,
  TYPE_PREFIX_PATTERN,
} from 'src/engine/avora/booking-events/booking-event.util';
import { isUuid } from 'src/engine/avora/identity/oidc-bearer.config';

// The messaging service's type namespace (for example
// `com.example.messages.message.`), for its SMS events as the booking service
// passes them on: optional, with no default in code. Unset, they are
// acknowledged and dropped.
export const readMessageEventTypePrefix = (
  env: Record<string, string | undefined>,
): string | undefined => {
  const configured = env.AVORA_MESSAGE_EVENT_TYPE_PREFIX?.trim();

  if (!isDefined(configured) || configured.length === 0) {
    return undefined;
  }

  if (!TYPE_PREFIX_PATTERN.test(configured)) {
    throw new BookingEventConfigError(
      'AVORA_MESSAGE_EVENT_TYPE_PREFIX must be dot-separated lowercase segments ending in a dot',
    );
  }

  return configured;
};

export type MessageEvent = {
  id: string;
  tenantId: string;
  // The message's own reference and id: one message is one thing that
  // happened, however many envelopes bring it.
  messageRef: string;
  messageId: string;
  occurredAt: Date;
} & (
  | { name: 'received'; lead: LeadReference; isPossibleOptOut: boolean }
  | { name: 'opted_out'; lead: LeadReference }
  // An answer or an opt-out of one of these, and nobody can tell which.
  | { name: 'ambiguous'; candidates: LeadReference[] }
  | { name: 'delivered'; lead: LeadReference | undefined }
);

export type ParsedMessageEvent =
  | { kind: 'message'; event: MessageEvent }
  // isFault: it should have named a sale, and an answer may have been lost.
  | { kind: 'ignored'; reason: string; type: string; isFault?: true }
  | { kind: 'invalid'; reason: string };

const MESSAGE_REFERENCE_PATTERN =
  /^[a-z][a-z0-9-]*:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):message\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// undefined: not an event of this kind, and for another reader to judge.
export const parseMessageEvent = (
  document: unknown,
  typePrefix: string | undefined,
): ParsedMessageEvent | undefined => {
  if (!isDefined(typePrefix) || !isRecord(document)) {
    return undefined;
  }

  const { specversion, id, type, subject, tenantid, data } = document;

  if (
    specversion !== '1.0' ||
    typeof type !== 'string' ||
    !type.startsWith(typePrefix)
  ) {
    return undefined;
  }

  const name = type.slice(typePrefix.length);

  if (name !== 'received' && name !== 'opted_out' && name !== 'delivered') {
    return { kind: 'ignored', reason: 'message event this server does not act on', type };
  }

  if (!isUuid(id)) {
    return { kind: 'invalid', reason: 'id' };
  }

  const reference = typeof subject === 'string' ? MESSAGE_REFERENCE_PATTERN.exec(subject) : null;

  if (reference === null) {
    return { kind: 'invalid', reason: 'subject' };
  }

  const [messageRef, tenantId, messageId] = reference;

  if (tenantid !== tenantId) {
    return { kind: 'invalid', reason: 'tenantid does not match the subject' };
  }

  if (
    !isRecord(data) ||
    typeof data.occurred_at !== 'string' ||
    Number.isNaN(Date.parse(data.occurred_at))
  ) {
    return { kind: 'invalid', reason: 'data' };
  }

  if (data.channel !== 'sms') {
    return { kind: 'ignored', reason: 'message of another channel', type };
  }

  const message = {
    id,
    tenantId,
    messageRef,
    messageId,
    occurredAt: new Date(data.occurred_at),
  };

  if (name === 'delivered') {
    const sentFor = parseLeadReference(data.caller_ref);

    return {
      kind: 'message',
      event: { ...message, name, lead: sentFor?.tenantId === tenantId ? sentFor : undefined },
    };
  }

  if (data.correlation === 'ambiguous') {
    const candidates = (Array.isArray(data.candidates) ? data.candidates : [])
      .map(parseLeadReference)
      .filter(isDefined)
      .filter((candidate) => candidate.tenantId === tenantId);

    return candidates.length > 0
      ? { kind: 'message', event: { ...message, name: 'ambiguous', candidates } }
      : { kind: 'ignored', reason: 'message of no lead here', type };
  }

  const lead = data.correlation === 'matched' ? parseLeadReference(data.caller_ref) : undefined;

  if (!isDefined(lead)) {
    return {
      kind: 'ignored',
      reason: 'message of no single lead',
      type,
      ...(data.correlation === 'matched' ? { isFault: true as const } : {}),
    };
  }

  if (lead.tenantId !== tenantId) {
    return { kind: 'invalid', reason: 'data' };
  }

  return {
    kind: 'message',
    event:
      name === 'received'
        ? { ...message, name, lead, isPossibleOptOut: data.possible_opt_out === true }
        : { ...message, name, lead },
  };
};
