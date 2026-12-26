import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { Ledger, parseFlight, validDate, trim } from '../src/index.js';

const day = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
const leg = (from, to, time) => ({
  number: 'ZZ 123', status: 'Expected',
  departure: { airport: { iata: from, countryCode: 'US', timeZone: 'America/New_York' }, scheduledTime: { local: `${day} ${time}-05:00`, utc: `${day} 15:00Z` }, terminal: 'B' },
  arrival: { airport: { iata: to, countryCode: 'US' } },
});

function setup(vars = {}, provider = () => Response.json([leg('AAA', 'BBB', '10:00')])) {
  const map = new Map(), calls = [];
  const storage = {
    get: async k => structuredClone(map.get(k)), put: async (k, v) => void map.set(k, structuredClone(v)), delete: async k => map.delete(k),
    list: async ({ prefix }) => new Map([...map].filter(([k]) => k.startsWith(prefix))),
  };
  const env = { ALLOWED_ORIGIN: 'https://app.example', MAX_LOOKUPS_31_DAYS: '2', RAPIDAPI_KEY: 'k', ACCESS_CODE: 'long enough code', ...vars };
  const ledger = new Ledger({ storage }, env);
  env.LEDGER = { idFromName: n => n, get: () => ({ fetch: u => ledger.fetch(new Request(u)) }) };
  globalThis.fetch = async (url, o) => { calls.push({ url: String(url), o }); return provider(); };
  const ask = (flight, code = 'long enough code', date = day) =>
    worker.fetch(new Request(`https://x/?flight=${flight}&date=${date}`, { headers: { Authorization: 'Bearer ' + encodeURIComponent(code) } }), env);
  return { ask, calls, env };
}

test('parses flight numbers', () => {
  assert.equal(parseFlight('ua 0123'), 'UA123');
  assert.equal(parseFlight('B6-7'), 'B67');
  for (const bad of ['', '123', 'UA', 'UA0', 'UA12345', 'UA1/../x']) assert.equal(parseFlight(bad), null);
});

test('accepts only real dates in range', () => {
  assert.ok(validDate(day));
  for (const bad of [null, '2026-02-31', '2020-01-01', '2099-01-01', 'x']) assert.equal(validDate(bad), false);
});

test('keeps separate legs and drops repeats', () => {
  assert.equal(trim([leg('AAA', 'BBB', '10:00'), leg('AAA', 'BBB', '10:00'), leg('BBB', 'CCC', '13:00')]).length, 2);
  assert.deepEqual(trim(null), []);
});

test('needs the right code, and a wrong one never calls the provider', async () => {
  const { ask, calls } = setup();
  assert.equal((await ask('ZZ123', 'wrong')).status, 401);
  assert.equal(calls.length, 0);
  const r = await ask('ZZ123');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), 'https://app.example');
  assert.equal((await r.json()).flights[0].dep.terminal, 'B');
  assert.equal(calls[0].o.headers['X-RapidAPI-Key'], 'k');
});

test('refuses to run with a short code', async () => {
  assert.equal((await setup({ ACCESS_CODE: 'short' }).ask('ZZ123', 'short')).status, 503);
});

test('repeats come from memory, and the cap holds when calls arrive together', async () => {
  const { ask, calls } = setup();
  await ask('ZZ123'); await ask('ZZ123');
  assert.equal(calls.length, 1);
  const s = (await Promise.all(['ZZ1', 'ZZ2', 'ZZ3'].map(f => ask(f)))).map(r => r.status).sort();
  assert.deepEqual(s, [200, 429, 429]);
  assert.equal(calls.length, 2);
});

test('no match is an empty list; provider trouble is an error', async () => {
  assert.deepEqual((await (await setup({}, () => new Response(null, { status: 204 })).ask('ZZ1')).json()).flights, []);
  assert.equal((await (await setup({}, () => new Response('', { status: 403 })).ask('ZZ1')).json()).error, 'key');
  assert.equal((await setup({}, () => { throw Error('x'); }).ask('ZZ1')).status, 502);
});
