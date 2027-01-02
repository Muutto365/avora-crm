import { isDefined } from 'twenty-shared/utils';

import { type AvoraOpportunityCommercialChangeEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-change.entity';
import { type AvoraOpportunityCommercialStateEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-state.entity';
import { decisionDigest } from 'src/engine/avora/commercial-state/commercial-state-digest.util';
import {
  evidenceRefs,
  projectCommercialState,
} from 'src/engine/avora/commercial-state/commercial-state-projection.util';
import {
  type CommercialStateSnapshot,
  type DecisionInputs,
} from 'src/engine/avora/commercial-state/commercial-state.types';

// The fields of the CRM's own records that a decision looks at. People change
// them without this module hearing of it, so they are read every time.
export type LiveFields = {
  stage: string | null;
  ownerId: string | null;
  isDeleted: boolean;
  doNotContact: boolean | null;
  isPartnerRequest: boolean;
};

// No record yet: a lead can be asked about before its own event has arrived.
export const NO_RECORD: LiveFields = {
  stage: null,
  ownerId: null,
  isDeleted: false,
  doNotContact: null,
  isPartnerRequest: false,
};

const NOTHING_KNOWN = projectCommercialState([]);

export const buildSnapshot = (
  tenantId: string,
  opportunityId: string,
  live: LiveFields,
  state: AvoraOpportunityCommercialStateEntity | null,
  changes: readonly AvoraOpportunityCommercialChangeEntity[],
): CommercialStateSnapshot => {
  const known = state ?? NOTHING_KNOWN;
  const inputs: DecisionInputs = {
    schema_version: 1,
    opportunity: `crm:${tenantId}:opportunity/${opportunityId}`,
    version: Number(state?.version ?? 0),
    stage: live.stage,
    owner_id: live.ownerId,
    deleted: live.isDeleted,
    intent: known.intent,
    resolution: known.resolution,
    resolution_until: known.resolutionUntil,
    resolution_until_reason: known.resolutionUntilReason,
    ownership:
      isDefined(state?.claimedBySubject) && isDefined(state.claimedAt)
        ? {
            type: 'human',
            subject: state.claimedBySubject,
            claimed_at: state.claimedAt.toISOString(),
          }
        : { type: 'none', subject: null, claimed_at: null },
    contact_restriction:
      known.contactRestrictions.length > 0 ? known.contactRestrictions : ['none'],
    needs_person: known.needsPerson,
    reply_unsettled: known.replyUnsettled,
    partner_request: live.isPartnerRequest,
    do_not_contact: live.doNotContact,
    promise_ref: known.promiseTaskRef,
  };

  return { ...inputs, digest: decisionDigest(inputs), evidence_refs: evidenceRefs(changes) };
};

// For somebody who may not read people. The digest is made anew: it covers the
// mark, which could be guessed from it.
export const withoutContact = ({
  digest: _digest,
  evidence_refs,
  ...inputs
}: CommercialStateSnapshot): CommercialStateSnapshot => {
  const visible: DecisionInputs = { ...inputs, do_not_contact: null };

  return { ...visible, digest: decisionDigest(visible), evidence_refs };
};
