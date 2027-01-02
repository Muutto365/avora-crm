// The commercial state of an opportunity, end to end.
//
// It is off in the server the other checks use; a second server on the same
// database has it on for the staff tenant. Called by boot-test.mjs while its
// key server runs.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { FIXED_ISSUER, fixedKey, mint, now, orgToken, staffToken, TENANT_STAFF } from './test-issuer.mjs';

const SERVER_DIR = resolve('packages/twenty-server');
const { Client } = createRequire(resolve(SERVER_DIR, 'package.json'))('pg');

const PORT = 3010;
const ENABLED_URL = `http://localhost:${PORT}`;
const ROOT = '/internal/avora/v1/opportunities';
const CLAIMERS = 12;
const CLAIM_ROUNDS = 8;

const serviceToken = (client) =>
  mint(
    {
      iss: FIXED_ISSUER,
      sub: randomUUID(),
      aud: ['avora-crm'],
      azp: client,
      client_id: client,
      preferred_username: `service-account-${client}`,
      typ: 'Bearer',
      iat: now(),
      exp: now() + 600,
    },
    { key: fixedKey },
  );

const startServer = async () => {
  let log = '';
  const server = spawn('node', ['dist/main'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      NODE_PORT: String(PORT),
      SERVER_URL: ENABLED_URL,
      AVORA_COMMERCIAL_STATE_TENANTS: TENANT_STAFF,
      AVORA_COMMERCIAL_STATE_READERS: 'state-reader',
      AVORA_COMMERCIAL_STATE_WRITERS: 'state-writer',
    },
  });
  const keep = (chunk) => {
    log = `${log}${chunk}`.slice(-8000);
  };
  server.stdout.on('data', keep);
  server.stderr.on('data', keep);

  for (let attempt = 0; attempt < 60 && server.exitCode === null; attempt += 1) {
    const health = await fetch(`${ENABLED_URL}/healthz`).catch(() => undefined);
    if (health?.ok) return { server, log: () => log };
    await new Promise((done) => setTimeout(done, 2000));
  }

  server.kill();
  throw new Error(`The server with the commercial state on did not start:\n${log}`);
};

const call = async (baseUrl, path, { method = 'POST', body, token } = {}) => {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    signal: AbortSignal.timeout(60_000),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json().catch(() => ({}));
  return { status: response.status, json };
};

// The erasure follows the deletion as an event, so it may take a moment.
const rowsLeft = async (opportunityId) => {
  const db = new Client({ connectionString: process.env.PG_DATABASE_URL });
  await db.connect();
  try {
    let count;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const { rows } = await db.query(
        `SELECT (SELECT count(*) FROM core."avoraOpportunityCommercialState" WHERE "opportunityId" = $1)
              + (SELECT count(*) FROM core."avoraOpportunityCommercialChange" WHERE "opportunityId" = $1) AS count`,
        [opportunityId],
      );
      count = Number(rows[0].count);
      if (count === 0) break;
      await new Promise((done) => setTimeout(done, 500));
    }
    return count;
  } finally {
    await db.end();
  }
};

export const commercialStateChecks = async ({ check, defaultUrl }) => {
  const reader = serviceToken('state-reader');
  const writer = serviceToken('state-writer');
  const people = Array.from({ length: CLAIMERS }, () => randomUUID());
  const as = (sub) => staffToken({ sub, roles: ['crm-admin'] });
  const record = (path, options = {}) => call(defaultUrl, path, { token: as(people[0]), ...options });

  const person = await record('/rest/people', { body: { name: { firstName: 'State', lastName: 'Person' } } });
  const personId = person.json?.data?.createPerson?.id;
  const created = await record('/rest/opportunities', { body: { name: 'State', pointOfContactId: personId } });
  const id = created.json?.data?.createOpportunity?.id;
  check('commercial state: seed an opportunity', created.status === 201 && Boolean(id), created);
  if (!id) return;

  // Off, as in every server that is not told otherwise.
  for (const [label, path, options] of [
    ['a service', 'commercial-state', { method: 'GET', token: reader }],
    ['a writing service', 'observations', { token: writer, body: {} }],
    ['a person', 'commercial-history', { method: 'GET', token: as(people[0]) }],
    ['a claim', 'claim', { token: as(people[0]) }],
  ]) {
    const result = await call(defaultUrl, `${ROOT}/${id}/${path}`, options);
    check(`commercial state: off by default for ${label}`, [403, 404].includes(result.status), result);
  }

  const { server, log } = await startServer();
  const onState = (path, options) => call(ENABLED_URL, `${ROOT}/${id}/${path}`, options);
  const read = async () => (await onState('commercial-state', { method: 'GET', token: reader })).json;

  try {
    const initial = await onState('commercial-state', { method: 'GET', token: reader });
    check(
      'commercial state: nothing is known of a new opportunity',
      initial.status === 200 &&
        initial.json.version === 0 &&
        initial.json.opportunity === `crm:${TENANT_STAFF}:opportunity/${id}` &&
        initial.json.intent === 'unknown' &&
        initial.json.resolution === 'unanswered' &&
        initial.json.do_not_contact === false &&
        /^[0-9a-f]{64}$/.test(initial.json.digest),
      initial,
    );

    for (const [label, token, status] of [
      ['no token', undefined, 401],
      ['a person', as(people[0]), 401],
      ['a service that may only write', writer, 403],
    ]) {
      const result = await onState('commercial-state', { method: 'GET', token });
      check(`commercial state: reading is refused to ${label} (${status})`, result.status === status, result);
    }
    const otherTenant = await onState('commercial-history', {
      method: 'GET',
      token: orgToken({ sub: randomUUID(), roles: ['crm-admin'] }),
    });
    check('commercial state: another tenant finds nothing (404)', otherTenant.status === 404, otherTenant);

    const delivery = {
      schema_version: 1,
      revision: 'boot-test',
      occurred_at: new Date(Date.now() - 60_000).toISOString(),
      observations: [
        {
          observation_id: randomUUID(),
          tool: 'record_outcome',
          params: { resolution: 'resolved_no_reminder', until: '2099-02-01', until_reason: 'keys' },
          source_ref: `kyyhky:${TENANT_STAFF}:message/${randomUUID()}`,
          source_sha256: 'a'.repeat(64),
          start: 0,
          end: 12,
        },
      ],
    };
    const first = await onState('observations', { token: writer, body: delivery });
    const again = await onState('observations', { token: writer, body: delivery });
    check(
      'commercial state: an open lead is resolved by what the customer said',
      first.status === 200 &&
        first.json.results?.[0]?.status === 'recorded' &&
        first.json.state?.version === 1 &&
        first.json.state?.resolution === 'resolved_no_reminder' &&
        first.json.state?.resolution_until === '2099-02-01' &&
        first.json.state?.stage === initial.json.stage,
      first,
    );
    check(
      'commercial state: a second delivery changes nothing',
      again.status === 200 &&
        again.json.results?.[0]?.status === 'duplicate' &&
        again.json.state?.digest === first.json.state?.digest,
      again,
    );
    const withWords = await onState('observations', {
      token: writer,
      body: { ...delivery, observations: [{ ...delivery.observations[0], phrase: 'x' }] },
    });
    check('commercial state: the customer\'s words are refused (400)', withWords.status === 400, withWords);

    await record(`/rest/opportunities/${id}`, { method: 'PATCH', body: { stage: 'MEETING' } });
    const moved = await read();
    check(
      'commercial state: a stage a person sets changes the digest, not the version',
      moved.stage === 'MEETING' && moved.version === 1 && moved.digest !== first.json.state?.digest,
      moved,
    );
    await record(`/rest/people/${personId}`, { method: 'PATCH', body: { doNotContact: true } });
    const marked = await read();
    check(
      'commercial state: so does the do-not-contact mark',
      marked.do_not_contact === true && marked.digest !== moved.digest,
      marked,
    );

    // Signed in once before, one by one: a first sign-in holds a database
    // connection while it waits for more, and a dozen at once starve the pool.
    for (const sub of people) {
      await onState('commercial-history', { method: 'GET', token: as(sub) });
    }
    const claims = await Promise.all(people.map((sub) => onState('claim', { token: as(sub) })));
    const winners = people.filter((_, index) => claims[index].status === 200);
    const losers = claims.filter(({ status }) => status !== 200);
    check(
      'commercial state: of claims at the same moment one wins, the others are told who (409)',
      winners.length === 1 &&
        losers.every(({ status, json }) => status === 409 && json.holder?.subject === winners[0]),
      claims.map(({ status, json }) => [status, json.message, json.holder?.subject?.slice(0, 8)]),
    );
    const claimed = await read();
    check(
      'commercial state: the claim is one version',
      claimed.version === 2 && claimed.ownership?.subject === winners[0],
      claimed,
    );

    const other = people.find((sub) => sub !== winners[0]);
    const notTheirs = await onState('release', { token: as(other), body: {} });
    check('commercial state: nobody releases another\'s claim by accident (409)', notTheirs.status === 409, notTheirs);
    const released = await onState('release', { token: as(winners[0]), body: {} });
    check(
      'commercial state: releasing raises the version',
      released.status === 200 && released.json.state?.version === 3 && released.json.state?.ownership?.type === 'none',
      released,
    );

    const correction = {
      idempotency_key: randomUUID(),
      expected_version: 3,
      set: { axis: 'resolution', value: 'awaiting_us' },
    };
    const corrected = await onState('corrections', { token: as(other), body: correction });
    check(
      'commercial state: a person corrects it',
      corrected.status === 200 && corrected.json.state?.resolution === 'awaiting_us' && corrected.json.state?.version === 4,
      corrected,
    );
    const member = staffToken({ sub: randomUUID(), roles: ['crm-member'] });
    const memberMay = async (update) => {
      const metadata = (query, variables) =>
        call(ENABLED_URL, '/metadata', { token: as(people[0]), body: { query, variables } });
      const roles = await metadata('query { getRoles { id label } }');
      const role = roles.json?.data?.getRoles?.find(({ label }) => label === 'Member');
      const result = await metadata(
        'mutation ($input: UpdateRoleInput!) { updateOneRole(updateRoleInput: $input) { id } }',
        { input: { id: role?.id, update } },
      );
      check('commercial state: set what a member may do', Boolean(result.json?.data?.updateOneRole?.id), result);
    };
    const memberReads = () => onState('commercial-history', { method: 'GET', token: member });
    const asMember = await memberReads();
    check('commercial state: a member who may read sees it', asMember.status === 200, asMember);
    const writes = { canUpdateAllObjectRecords: false, canSoftDeleteAllObjectRecords: false, canDestroyAllObjectRecords: false };
    await memberMay(writes);
    for (const [path, body] of [
      ['claim', undefined],
      ['release', { held_by: winners[0] }],
      ['corrections', { ...correction, idempotency_key: randomUUID(), expected_version: 4 }],
    ]) {
      const refused = await onState(path, { token: member, body });
      check(`commercial state: a role that may not update gets no ${path} (403)`, refused.status === 403, refused);
    }
    const stillReads = await memberReads();
    check('commercial state: and may still read', stillReads.status === 200, stillReads);
    await memberMay({ ...writes, canReadAllObjectRecords: false });
    const blind = await memberReads();
    check('commercial state: a role that may not read gets nothing (403)', blind.status === 403, blind);
    await memberMay({
      canReadAllObjectRecords: true,
      canUpdateAllObjectRecords: true,
      canSoftDeleteAllObjectRecords: true,
      canDestroyAllObjectRecords: true,
    });

    const stale = await onState('corrections', {
      token: as(other),
      body: { ...correction, idempotency_key: randomUUID() },
    });
    check(
      'commercial state: a correction of an older version is refused (409)',
      stale.status === 409 && stale.json.version === 4,
      stale,
    );
    const history = await onState('commercial-history', { method: 'GET', token: as(other) });
    check(
      'commercial state: the history says who did what',
      history.status === 200 &&
        history.json.changes?.map(({ kind }) => kind).join() === 'set_resolution,release,claim,record_outcome' &&
        history.json.changes?.[0]?.actor === `human:${other}`,
      history,
    );

    for (let round = 1; round <= CLAIM_ROUNDS; round += 1) {
      const fresh = await record('/rest/opportunities', { body: { name: `State ${round}` } });
      const path = `${ROOT}/${fresh.json?.data?.createOpportunity?.id}/claim`;
      const answers = await Promise.all(people.map((sub) => call(ENABLED_URL, path, { token: as(sub) })));
      check(
        `commercial state: one of them wins every time (round ${round})`,
        answers.filter(({ status }) => status === 200).length === 1 &&
          answers.every(({ status }) => [200, 409].includes(status)),
        answers.map(({ status, json }) => [status, json.message]),
      );
    }

    // Erased through the server that has it off: nothing may outlive it.
    await record(`/rest/opportunities/${id}`, { method: 'DELETE' });
    const left = await rowsLeft(id);
    check('commercial state: erasing an opportunity erases its state and history', left === 0, left);
    const gone = await onState('commercial-state', { method: 'GET', token: reader });
    check('commercial state: nothing is left of an erased opportunity (404)', gone.status === 404, gone);
  } catch (error) {
    console.log(log());
    throw error;
  } finally {
    server.kill();
  }
};
