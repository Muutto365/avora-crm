import { type AvoraOpportunityCommercialStateEntity } from 'src/engine/avora/commercial-state/avora-opportunity-commercial-state.entity';
import { decisionDigest } from 'src/engine/avora/commercial-state/commercial-state-digest.util';
import {
  buildSnapshot,
  type LiveFields,
} from 'src/engine/avora/commercial-state/commercial-state-snapshot.util';
import { type DecisionInputs } from 'src/engine/avora/commercial-state/commercial-state.types';

const TENANT = '1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const OPPORTUNITY_ID = '22222222-2222-4222-8222-222222222222';

const INPUTS: DecisionInputs = {
  schema_version: 1,
  opportunity: `crm:${TENANT}:opportunity/${OPPORTUNITY_ID}`,
  version: 4,
  stage: 'PRICE_SEEN',
  owner_id: null,
  deleted: false,
  intent: 'interested',
  resolution: 'awaiting_customer',
  resolution_until: null,
  resolution_until_reason: null,
  ownership: { type: 'none', subject: null, claimed_at: null },
  contact_restriction: 'none',
  contact_restrictions: [],
  needs_person: false,
  do_not_contact: false,
  promise_ref: null,
};

// Another value for each input. A new input does not compile until it is here.
const ANOTHER: { [TKey in keyof DecisionInputs]: unknown } = {
  schema_version: 2,
  opportunity: `crm:${TENANT}:opportunity/33333333-3333-4333-8333-333333333333`,
  version: 5,
  stage: 'CUSTOMER',
  owner_id: 'member-1',
  deleted: true,
  intent: 'comparing',
  resolution: 'declined',
  resolution_until: '2027-02-01',
  resolution_until_reason: 'keys',
  ownership: { type: 'human', subject: 'person-1', claimed_at: '2027-01-02T10:00:00.000Z' },
  contact_restriction: 'sms_only',
  contact_restrictions: ['sms_only'],
  needs_person: true,
  do_not_contact: null,
  promise_ref: `kajo:${TENANT}:task/TEH-12`,
};

describe('decisionDigest', () => {
  it.each(Object.keys(ANOTHER) as (keyof DecisionInputs)[])('changes with %s', (key) => {
    expect(decisionDigest({ ...INPUTS, [key]: ANOTHER[key] } as DecisionInputs)).not.toBe(
      decisionDigest(INPUTS),
    );
  });

  it('tells who holds a claim, and since when', () => {
    const held = (subject: string, claimedAt: string) =>
      decisionDigest({
        ...INPUTS,
        ownership: { type: 'human', subject, claimed_at: claimedAt },
      });

    expect(
      new Set([
        held('person-1', '2027-01-02T10:00:00.000Z'),
        held('person-2', '2027-01-02T10:00:00.000Z'),
        held('person-1', '2027-01-02T11:00:00.000Z'),
      ]).size,
    ).toBe(3);
  });

  it('does not depend on the order of the keys', () => {
    expect(
      decisionDigest(
        Object.fromEntries(Object.entries(INPUTS).reverse()) as unknown as DecisionInputs,
      ),
    ).toBe(decisionDigest(INPUTS));
  });
});

describe('buildSnapshot', () => {
  const live: LiveFields = {
    stage: 'PRICE_SEEN',
    ownerId: null,
    isDeleted: false,
    doNotContact: false,
  };
  const state = {
    version: '7',
    intent: 'interested',
    resolution: 'awaiting_customer',
    resolutionUntil: null,
    resolutionUntilReason: null,
    contactRestrictions: [],
    needsPerson: false,
    promiseTaskRef: null,
    claimedBySubject: null,
    claimedAt: null,
  } as AvoraOpportunityCommercialStateEntity;
  const snapshot = (overrides: Partial<LiveFields> = {}) =>
    buildSnapshot(TENANT, OPPORTUNITY_ID, { ...live, ...overrides }, state, []);

  it.each([
    ['the stage', { stage: 'LOST' }],
    ['the owner', { ownerId: 'member-1' }],
    ['the trash', { isDeleted: true }],
    ['the do-not-contact mark', { doNotContact: true }],
    ['a mark nobody can tell', { doNotContact: null }],
  ])('gives another digest at the same version when a person changes %s', (_, overrides) => {
    expect(snapshot(overrides).version).toBe(snapshot().version);
    expect(snapshot(overrides).digest).not.toBe(snapshot().digest);
  });

  it('answers every restriction that holds, and the strictest by itself', () => {
    expect(
      buildSnapshot(
        TENANT,
        OPPORTUNITY_ID,
        live,
        { ...state, contactRestrictions: ['no_calls', 'no_automated'] },
        [],
      ),
    ).toMatchObject({
      contact_restriction: 'no_automated',
      contact_restrictions: ['no_calls', 'no_automated'],
    });
  });

  it('digests exactly what it answers', () => {
    const { digest, evidence_refs: _, ...inputs } = snapshot();

    expect(digest).toBe(decisionDigest(inputs));
    expect(Object.keys(inputs).sort()).toEqual(Object.keys(ANOTHER).sort());
  });

  it('answers version 0 and no yes for an opportunity nothing is known of', () => {
    expect(buildSnapshot(TENANT, OPPORTUNITY_ID, live, null, [])).toMatchObject({
      version: 0,
      intent: 'unknown',
      resolution: 'unanswered',
      contact_restriction: 'none',
      contact_restrictions: [],
      ownership: { type: 'none', subject: null, claimed_at: null },
      evidence_refs: [],
    });
  });
});
