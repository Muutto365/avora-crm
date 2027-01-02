import {
  asRecorded,
  decided,
  observed,
  SOURCE,
} from 'src/engine/avora/commercial-state/__tests__/commercial-state-fixtures-for-spec';
import {
  evidenceRefs,
  projectCommercialState,
} from 'src/engine/avora/commercial-state/commercial-state-projection.util';
import { type CommercialChange } from 'src/engine/avora/commercial-state/commercial-state.types';

const project = (...changes: (CommercialChange & { id?: string })[]) =>
  projectCommercialState(asRecorded(changes));

const permutations = <TItem>(items: readonly TItem[]): TItem[][] =>
  items.length < 2
    ? [[...items]]
    : items.flatMap((item, index) =>
        permutations(items.filter((_, other) => other !== index)).map((rest) => [item, ...rest]),
      );

describe('projectCommercialState', () => {
  it('knows nothing of a customer who has said nothing', () => {
    expect(project()).toEqual({
      intent: 'unknown',
      resolution: 'unanswered',
      resolutionUntil: null,
      resolutionUntilReason: null,
      contactRestrictions: [],
      needsPerson: false,
      replyUnsettled: false,
      promiseTaskRef: null,
    });
  });

  it('takes what the customer said last, in whatever order it arrives', () => {
    const history = [
      observed('record_intent', 'interested', '09:00'),
      observed('record_outcome', 'awaiting_customer', '09:00'),
      observed('record_outcome', 'resolved_no_reminder', '10:00', {
        until: '2027-02-01',
        untilReason: 'keys',
      }),
      observed('record_contact_preference', 'sms_only', '10:00'),
      observed('record_intent', 'comparing', '11:00'),
    ];

    for (const order of permutations(history)) {
      expect(project(...order)).toEqual({
        intent: 'comparing',
        resolution: 'resolved_no_reminder',
        resolutionUntil: '2027-02-01',
        resolutionUntilReason: 'keys',
        contactRestrictions: ['sms_only'],
        needsPerson: false,
        replyUnsettled: false,
        promiseTaskRef: null,
      });
    }
  });

  it('believes neither of two things said at the same moment', () => {
    const changes = [
      observed('record_intent', 'interested', '09:00'),
      observed('record_intent', 'not_interested', '09:00'),
      observed('record_outcome', 'declined', '09:00'),
      observed('record_outcome', 'awaiting_customer', '09:00'),
    ];

    for (const order of permutations(changes)) {
      expect(project(...order)).toMatchObject({ intent: 'unknown', resolution: 'awaiting_us' });
    }
  });

  it('keeps a person’s decision against an older observation that arrives later', () => {
    expect(
      project(
        decided('set_resolution', 'awaiting_us', '12:00'),
        decided('set_intent', 'interested', '12:00'),
        observed('record_outcome', 'declined', '11:00'),
        observed('record_intent', 'not_interested', '12:00'),
      ),
    ).toMatchObject({ resolution: 'awaiting_us', intent: 'interested' });
  });

  it('lets the customer change their mind after a person’s decision', () => {
    expect(
      project(
        decided('set_resolution', 'declined', '12:00'),
        observed('record_outcome', 'awaiting_us', '13:00'),
      ).resolution,
    ).toBe('awaiting_us');
  });

  it('starts over when the lead is opened again, but not what was asked about contact', () => {
    const reopened = decided('reopen', null, '12:00', { actor: 'system:booking/funnel' });
    const before = [
      observed('record_outcome', 'declined', '11:00'),
      observed('record_intent', 'not_interested', '11:00'),
      observed('record_contact_preference', 'no_calls', '11:00'),
    ];

    for (const order of permutations([...before, reopened])) {
      expect(project(...order)).toMatchObject({
        intent: 'unknown',
        resolution: 'unanswered',
        contactRestrictions: ['no_calls'],
      });
    }

    expect(
      project(reopened, observed('record_outcome', 'awaiting_us', '13:00')).resolution,
    ).toBe('awaiting_us');
  });

  it('lets observations tighten the contact restriction, and only a person loosen it', () => {
    const noContact = observed('record_contact_preference', 'no_contact', '09:00');
    const callMe = observed('record_contact_preference', 'call_me', '10:00');
    const cleared = decided('remove_contact_restriction', 'no_contact', '11:00');

    expect(project(noContact, callMe).contactRestrictions).toEqual(['no_contact']);
    expect(project(noContact, callMe, cleared).contactRestrictions).toEqual([]);
    expect(
      project(noContact, cleared, observed('record_contact_preference', 'sms_only', '12:00'))
        .contactRestrictions,
    ).toEqual(['sms_only']);
  });

  it.each(['no_contact', 'no_calls', 'sms_only'])(
    'lifts only what the person knew of when they removed %s',
    (restriction) => {
      const first = observed('record_contact_preference', restriction, '09:00');
      const second = observed('record_contact_preference', restriction, '10:00');
      const removed = decided('remove_contact_restriction', restriction, '11:00');

      expect(project(first, second, removed).contactRestrictions).toEqual([]);
      // Said before they decided, and heard of after.
      expect(project(first, removed, second).contactRestrictions).toEqual([restriction]);
      expect(project(removed, first).contactRestrictions).toEqual([restriction]);
      expect(
        project(first, removed, second, {
          ...decided('remove_contact_restriction', restriction, '12:00'),
          id: 'again',
        }).contactRestrictions,
      ).toEqual([]);
    },
  );

  it.each(['no_contact', 'no_calls', 'sms_only'])(
    'keeps %s when a service supersedes it, with any tool',
    (restriction) => {
      const asked = {
        ...observed('record_contact_preference', restriction, '09:00'),
        id: 'asked',
      };

      for (const again of [
        observed('record_contact_preference', 'call_me', '10:00', { supersedesId: 'asked' }),
        observed('record_intent', 'interested', '10:00', { supersedesId: 'asked' }),
        observed('record_competitor', null, '10:00', { supersedesId: 'asked' }),
      ]) {
        expect(project(asked, again).contactRestrictions).toEqual([restriction]);
      }

      expect(
        project(asked, decided('retract', null, '10:00', { supersedesId: 'asked' }))
          .contactRestrictions,
      ).toEqual([]);
    },
  );

  it('adds restrictions up, and lifts one without the others', () => {
    const noCalls = {
      ...observed('record_contact_preference', 'no_calls', '09:00'),
      id: 'no-calls',
    };
    const noAutomated = decided('add_contact_restriction', 'no_automated', '10:00');
    const smsOnly = observed('record_contact_preference', 'sms_only', '11:00');

    for (const order of permutations([noCalls, noAutomated, smsOnly])) {
      expect(project(...order).contactRestrictions).toEqual([
        'no_calls',
        'sms_only',
        'no_automated',
      ]);
    }

    for (const lifted of [
      decided('retract', null, '12:00', { supersedesId: 'no-calls' }),
      decided('remove_contact_restriction', 'no_calls', '12:00'),
    ]) {
      expect(project(noCalls, noAutomated, lifted).contactRestrictions).toEqual(['no_automated']);
    }
  });

  describe('an answer nobody has interpreted', () => {
    const crm = { actor: 'system:crm' };
    const replied = (time: string, code: string | null = null) =>
      decided('reply_received', code, time, crm);
    const optedOut = (time: string) => decided('opted_out', null, time, crm);

    it('pauses automation until a person settles it, whatever is read from it', () => {
      const answer = replied('10:00');
      const readings = [
        [observed('record_outcome', 'awaiting_customer', '11:00')],
        [observed('record_outcome', 'awaiting_customer', '10:00')],
        [observed('record_outcome', 'awaiting_customer', '11:00', { until: '2026-12-01' })],
        [
          observed('record_intent', 'interested', '10:00'),
          observed('record_intent', 'not_interested', '10:00'),
          observed('record_outcome', 'awaiting_customer', '10:00'),
        ],
        [decided('reopen', null, '10:05', crm)],
      ];

      for (const reading of readings) {
        for (const order of permutations([answer, ...reading])) {
          expect(project(...order).replyUnsettled).toBe(true);
        }
      }

      const strict = { ...observed('record_outcome', 'declined', '10:00'), id: 'strict' };
      const milder = observed('record_outcome', 'awaiting_customer', '10:00', {
        supersedesId: 'strict',
      });

      expect(project(answer, strict, milder).replyUnsettled).toBe(true);
    });

    it('is settled by what a person says of it afterwards, and by nothing else', () => {
      const answer = { ...replied('10:00'), id: 'answer' };
      const settling = [
        decided('set_resolution', 'awaiting_customer', '11:00'),
        decided('remove_contact_restriction', 'no_automated', '11:00'),
        decided('add_contact_restriction', 'no_automated', '11:00'),
        decided('add_contact_restriction', 'no_contact', '11:00'),
        decided('retract', null, '11:00', { supersedesId: 'answer' }),
      ];
      const other = [
        decided('set_intent', 'interested', '11:00'),
        decided('remove_contact_restriction', 'sms_only', '11:00'),
        decided('add_contact_restriction', 'sms_only', '11:00'),
        decided('remove_contact_restriction', 'no_contact', '11:00'),
        decided('set_promise', null, '11:00'),
        decided('claim', null, '11:00'),
        decided('release', null, '11:00'),
      ];

      for (const decision of settling) {
        expect(project(answer, decision).replyUnsettled).toBe(false);
        // The next answer is a new one.
        expect(project(answer, decision, replied('12:00')).replyUnsettled).toBe(true);
      }

      for (const decision of other) {
        expect(project(answer, decision).replyUnsettled).toBe(true);
      }

      // Made before the answer was recorded, though it says a later time.
      for (const decision of settling.slice(0, 4)) {
        expect(project(decision, answer).replyUnsettled).toBe(true);
      }
    });

    it('is unsettled again when the person takes their word back', () => {
      const settled = {
        ...decided('set_resolution', 'awaiting_customer', '11:00'),
        id: 'settled',
      };

      expect(
        project(
          replied('10:00'),
          settled,
          decided('retract', null, '12:00', { supersedesId: 'settled' }),
        ).replyUnsettled,
      ).toBe(true);
    });

    it('shows that it waits for us, until something says what it was', () => {
      const earlier = observed('record_outcome', 'awaiting_customer', '09:00');

      expect(project(earlier, replied('10:00')).resolution).toBe('awaiting_us');

      for (const order of permutations([
        replied('10:00'),
        observed('record_outcome', 'resolved_no_reminder', '10:00'),
        earlier,
      ])) {
        expect(project(...order).resolution).toBe('resolved_no_reminder');
      }
    });

    it('changes nothing newer when it arrives late', () => {
      expect(
        project(decided('set_resolution', 'declined', '12:00'), replied('10:00')).resolution,
      ).toBe('declined');
      expect(project(decided('reopen', null, '12:00'), replied('10:00')).resolution).toBe(
        'unanswered',
      );
    });

    it('needs a person while it may be an opt-out, and not when one has seen it', () => {
      const possible = replied('10:00', 'possible_opt_out');
      const settled = decided('remove_contact_restriction', 'no_automated', '11:00');

      expect(project(possible)).toMatchObject({ needsPerson: true, contactRestrictions: [] });
      expect(project(possible, decided('set_intent', 'interested', '11:00')).needsPerson).toBe(
        true,
      );
      expect(
        project(possible, decided('remove_contact_restriction', 'no_calls', '11:00')).needsPerson,
      ).toBe(true);
      expect(project(possible, settled)).toMatchObject({
        needsPerson: false,
        contactRestrictions: [],
      });
      expect(
        project(possible, decided('add_contact_restriction', 'no_automated', '11:00')),
      ).toMatchObject({ needsPerson: false, contactRestrictions: ['no_automated'] });
      // Decided before the answer had arrived, whenever it was written.
      expect(project(settled, possible).needsPerson).toBe(true);
    });

    it('only needs a person when it may be of another sale', () => {
      const declined = decided('set_resolution', 'declined', '09:00');
      const ambiguous = replied('10:00', 'ambiguous');

      expect(project(declined, ambiguous)).toEqual({ ...project(declined), needsPerson: true });
      expect(
        project(
          declined,
          ambiguous,
          decided('remove_contact_restriction', 'no_automated', '11:00'),
        ),
      ).toEqual(project(declined));
    });

    it('keeps an opt-out through what the customer says later', () => {
      const smsOnly = observed('record_contact_preference', 'sms_only', '11:00');

      for (const order of permutations([optedOut('10:00'), smsOnly])) {
        expect(project(...order).contactRestrictions).toEqual(['sms_only', 'no_automated']);
      }
    });

    it('lowers no_contact by no opt-out, and sets it by none', () => {
      const noContact = observed('record_contact_preference', 'no_contact', '09:00');

      expect(project(optedOut('10:00')).contactRestrictions).toEqual(['no_automated']);

      for (const order of permutations([noContact, optedOut('10:00')])) {
        expect(project(...order).contactRestrictions).toEqual(['no_automated', 'no_contact']);
      }
    });

    it('lets only a person who knew of an opt-out lift it', () => {
      const cleared = decided('remove_contact_restriction', 'no_automated', '12:00');

      expect(project(optedOut('10:00'), cleared).contactRestrictions).toEqual([]);
      expect(project(cleared, optedOut('10:00')).contactRestrictions).toEqual(['no_automated']);
    });
  });

  it('drops what was superseded, and what it superseded stays dropped', () => {
    const wrong = { ...observed('record_outcome', 'declined', '09:00'), id: 'wrong' };
    const retracted = { ...decided('retract', null, '10:00', { supersedesId: 'wrong' }), id: 'r' };

    expect(project(wrong).resolution).toBe('declined');
    expect(project(wrong, retracted).resolution).toBe('unanswered');
    expect(
      project(
        wrong,
        {
          ...observed('record_outcome', 'awaiting_us', '09:00', { supersedesId: 'wrong' }),
          id: 'second',
        },
        decided('retract', null, '10:00', { supersedesId: 'second' }),
      ).resolution,
    ).toBe('unanswered');
  });

  it('holds the newest promise, until it is taken away', () => {
    const taskRef = 'kajo:1d2c3b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d:task/TEH-12';
    const promise = decided('set_promise', null, '09:00', { taskRef });

    expect(project(promise).promiseTaskRef).toBe(taskRef);
    expect(project(decided('set_promise', null, '10:00'), promise).promiseTaskRef).toBeNull();
  });

  it('names where the observations that count were made, once each', () => {
    const sourceRef = SOURCE;

    expect(
      evidenceRefs(
        asRecorded([
          observed('record_intent', 'interested', '09:00', { sourceRef }),
          observed('record_objection', 'price', '09:00', { sourceRef }),
          observed('record_competitor', null, '10:00'),
          { ...observed('record_outcome', 'declined', '11:00'), id: 'wrong' },
          decided('retract', null, '12:00', { supersedesId: 'wrong' }),
        ]),
      ),
    ).toEqual([observed('record_competitor', null, '10:00').sourceRef, sourceRef]);
  });
});
