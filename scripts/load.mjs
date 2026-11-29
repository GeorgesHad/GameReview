import console from 'node:console';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL, URL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { loopback, scenarios, scopedSession, writes } from './load-scenarios.mjs';

const profiles = { smoke: [1, 5, 2], normal: [10, 30, 10], busy: [30, 60, 30], stress: [1, 60, 5] };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const providerCodes = new Set(['QUOTA_EXCEEDED', 'RECORDING_NOT_FOUND', 'RECORDING_BUSY', 'RECORDING_CONFLICT',
  'PARTS_INCOMPLETE', 'MATCH_SCOPE_REQUIRED', 'MATCH_NOT_FOUND', 'INVALID_CREDENTIALS', 'AUTH_RATE_LIMIT',
  'SIGN_IN_REQUIRED', 'SUPABASE_UNAVAILABLE', 'MATCH_DATABASE_FAILED', 'R2_FAILED', 'STORAGE_UNCONFIGURED',
  'INVALID_INPUT', 'INVALID_NOTE', 'INVALID_VIDEO_MAPPING', 'IMPORT_ID_REUSED', 'ARCHIVE_PENDING', 'RESTORE_FILE_MISMATCH']);
const failureCode = /^[A-Z][A-Z0-9_]{1,63}$/;

function requireConfig(condition, message) {
  if (!condition) throw new Error(message);
}

export function settings(env) {
  const integer = (key, fallback, min, max) => {
    const value = env[key] === undefined ? fallback : Number(env[key]);
    requireConfig(Number.isInteger(value) && value >= min && value <= max, `${key} must be an integer from ${min} to ${max}.`);
    return value;
  };
  const id = (name, optional = false) => {
    const value = env[name];
    if (!value && optional) return undefined;
    requireConfig(typeof value === 'string' && uuid.test(value), `${name} must be a UUID.`);
    return value.toLowerCase();
  };
  const scenario = env.LOAD_SCENARIO ?? 'auth';
  const profile = env.LOAD_PROFILE ?? 'smoke';
  requireConfig(scenarios.includes(scenario), 'Choose a supported LOAD_SCENARIO.');
  requireConfig(Object.hasOwn(profiles, profile), 'Choose a supported LOAD_PROFILE.');
  const [min, max, initial] = profiles[profile];
  const safeMax = integer('LOAD_MAX_VUS', profile === 'stress' ? undefined : max, min, max);
  const vus = integer('LOAD_VUS', Math.min(safeMax, initial), min, safeMax);
  let base;
  try { base = new URL(env.LOAD_BASE_URL ?? 'http://127.0.0.1:8787'); } catch { throw new Error('Set LOAD_BASE_URL to an HTTP origin.'); }
  requireConfig(['http:', 'https:'].includes(base.protocol) && base.href === `${base.origin}/`, 'Use a bare HTTP origin for LOAD_BASE_URL.');
  const hosted = !loopback(base.hostname);
  if (hosted) {
    requireConfig(env.LOAD_ALLOW_HOSTED === '1' && base.protocol === 'https:' && profile === 'smoke' && !writes.has(scenario),
      'Hosted runs require explicit LOAD_ALLOW_HOSTED=1, HTTPS and a read-only smoke scenario.');
  }
  const duration = integer('LOAD_DURATION_SECONDS', 10, 2, hosted ? 60 : 180);
  const rps = integer('LOAD_MAX_RPS', hosted ? 2 : 25, 1, hosted ? 2 : 120);
  const fixture = env.LOAD_FIXTURE_OPPONENT;
  if (writes.has(scenario)) {
    requireConfig(env.LOAD_DISPOSABLE_LOCAL === '1' && /^Load fixture [\w-]{6,80}$/.test(fixture ?? ''),
      'Writes require LOAD_DISPOSABLE_LOCAL=1 and the exact disposable match name, starting with "Load fixture ".');
  }
  if (scenario === 'lifecycle') requireConfig(vus === 1, 'Lifecycle runs require exactly one virtual user.');
  if (scenario === 'contention') requireConfig(vus >= 2, 'Contention runs require at least two virtual users.');
  let accounts;
  try { accounts = JSON.parse(env.LOAD_ACCOUNTS_JSON ?? JSON.stringify([{ username: env.LOAD_USERNAME, password: env.LOAD_PASSWORD }])); }
  catch { throw new Error('LOAD_ACCOUNTS_JSON must be an array of test accounts.'); }
  requireConfig(Array.isArray(accounts) && accounts.length >= 1 && accounts.length <= 60
    && accounts.every((account) => /^[a-z0-9][a-z0-9_-]{2,47}$/.test(account?.username ?? '')
      && typeof account.password === 'string' && account.password.length > 0 && account.password.length <= 512),
  'Configure dedicated test accounts through the environment.');
  return {
    scenario, profile, base, hosted, vus, duration, rps, accounts, fixture,
    team: id('LOAD_TEAM_ID'), category: id('LOAD_CATEGORY_ID'),
    match: id('LOAD_MATCH_ID', scenario === 'auth'), recording: id('LOAD_RECORDING_ID', true),
    videoPath: env.LOAD_MP4 ?? new URL('../tests/fixtures/video-poc.mp4', import.meta.url),
  };
}

async function video(path) {
  const file = await open(path);
  try {
    const { size } = await file.stat();
    requireConfig(size > 0 && size <= 8 * 1024 * 1024, 'LOAD_MP4 must be a disposable MP4 under 8 MiB.');
    const bytes = await file.readFile();
    requireConfig(bytes.length === size && bytes.toString('ascii', 4, 8) === 'ftyp', 'LOAD_MP4 must be a stable MP4 fixture.');
    return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally { await file.close(); }
}

class ScenarioFailure extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function metrics(values, seconds) {
  const times = values.map(({ elapsed }) => elapsed).sort((a, b) => a - b);
  const round = (number) => +number.toFixed(2);
  const percentile = (p) => times.length ? round(times[Math.ceil(times.length * p) - 1]) : null;
  const status = {};
  let errors = 0;
  let timeouts = 0;
  for (const sample of values) {
    status[sample.status] = (status[sample.status] ?? 0) + 1;
    if (sample.failed) errors++;
    if (sample.status === 'timeout') timeouts++;
  }
  return {
    requests: times.length, requestsPerSecond: round(times.length / seconds),
    averageMs: times.length ? round(times.reduce((sum, time) => sum + time, 0) / times.length) : null,
    medianMs: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99),
    errors, errorRate: times.length ? +(errors / times.length).toFixed(6) : 0, timeouts, status,
  };
}

export async function run(config, fetcher = globalThis.fetch) {
  if (['storage', 'contention', 'lifecycle'].includes(config.scenario)) config = { ...config, video: await video(config.videoPath) };
  const samples = new Map();
  const failures = {};
  const matchReferences = [];
  const state = { cleanup: [], accepted: 0, rejected: 0 };
  let completed = 0;
  let nextRequest = 0;
  let nextLogin = 0;
  let stop = false;

  async function request(token, name, path, { method = 'GET', body, raw, expected } = {}) {
    const now = performance.now();
    const slot = Math.max(now, nextRequest, name === 'auth.login' ? nextLogin : 0);
    // Schedule sign-ins independently so one waiting sign-in cannot block ordinary traffic.
    if (name === 'auth.login') {
      nextLogin = slot + (config.hosted ? 1000 : 1000 / config.rps);
      if (slot > now) await delay(slot - now);
    }
    const tick = Math.max(performance.now(), nextRequest);
    nextRequest = tick + 1000 / config.rps;
    if (tick > performance.now()) await delay(tick - performance.now());
    if (config.hosted && (stop || performance.now() >= finish)) throw new ScenarioFailure('HOSTED_WINDOW_ENDED');
    const headers = {};
    if (token && !raw) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined || raw) headers['Content-Type'] = raw ? 'video/mp4' : 'application/json';
    const started = performance.now();
    let status;
    let data;
    let reason = 'TRANSPORT_FAILURE';
    let requestId;
    try {
      const response = await fetcher(new URL(path, config.base), {
        method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
        redirect: 'manual', signal: globalThis.AbortSignal.timeout(8000),
      });
      status = response.status;
      const value = response.headers.get('x-request-id');
      if (value && uuid.test(value)) requestId = value;
      if (raw) await response.body?.cancel();
      else if (status !== 204) {
        try { data = await response.json(); }
        catch (error) {
          if (error instanceof SyntaxError) reason = 'INVALID_JSON_RESPONSE';
          else throw error;
        }
      }
      if (response.ok && reason !== 'INVALID_JSON_RESPONSE') reason = undefined;
      else if (providerCodes.has(data?.error?.code)) reason = data.error.code;
      else if (reason === 'TRANSPORT_FAILURE') reason = `HTTP_${status}`;
    } catch (error) {
      status = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network';
      reason = status === 'timeout' ? 'REQUEST_TIMEOUT' : 'TRANSPORT_FAILURE';
    }
    const allowed = expected?.[0] === status && expected[1] === reason;
    const sample = { status, elapsed: performance.now() - started, failed: !!reason && !allowed };
    const series = samples.get(name) ?? [];
    series.push(sample);
    samples.set(name, series);
    if (requestId && (matchReferences.length < 8 || (reason && matchReferences.length < 24))) {
      matchReferences.push({ operation: name, status, requestId });
    }
    if (config.hosted && status === 429) stop = true;
    if (reason && !allowed) throw new ScenarioFailure(reason);
    return allowed ? { expected: reason } : data;
  }

  function report(error) {
    const reason = error instanceof ScenarioFailure ? error.reason : error instanceof Error ? error.message : '';
    if (reason === 'HOSTED_WINDOW_ENDED') return;
    const label = failureCode.test(reason) ? reason : 'SCENARIO_FAILED';
    failures[label] = (failures[label] ?? 0) + 1;
  }

  const startedAt = new Date().toISOString();
  const start = performance.now();
  const finish = start + config.duration * 1000;
  await Promise.all(Array.from({ length: config.vus }, async (_, index) => {
    if (config.profile === 'stress') await delay(Math.floor(index / config.vus * config.duration * 600));
    try {
      const account = config.accounts[index % config.accounts.length];
      const tokens = await request(null, 'auth.login', '/api/v1/auth/password', {
        method: 'POST', body: { username: account.username, password: account.password },
      });
      if (typeof tokens?.access_token !== 'string') throw new Error('NO_SESSION');
      const session = scopedSession(config, request.bind(null, tokens.access_token), state);
      const team = await session.scope();
      if (config.scenario === 'contention') state.session ??= session;
      do {
        await session[config.scenario](team.role);
        completed++;
      } while (!writes.has(config.scenario) && !stop && performance.now() < finish);
    } catch (error) {
      report(error);
    }
  }));

  if (config.scenario === 'contention' && state.session && state.before) {
    try {
      const current = await state.session.totals();
      if (!state.accepted || !state.rejected) throw new Error('CONTENTION_NOT_EXERCISED');
      if (current.occupied > current.limit
        || current.occupied !== state.before.occupied + state.accepted * config.video.bytes.length) throw new Error('RESERVATION_TOTAL_MISMATCH');
    } catch (error) { report(error); }
  }
  for (const cleanup of state.cleanup) {
    try { await cleanup(); } catch (error) { report(error); }
  }
  if (state.before && state.session) {
    try {
      if ((await state.session.totals()).occupied !== state.before.occupied) throw new Error('RESERVATION_NOT_RELEASED');
    } catch (error) { report(error); }
  }
  if (completed === 0) report(new Error('NO_COMPLETED_ITERATIONS'));
  const elapsedSeconds = (performance.now() - start) / 1000;
  return {
    scenario: config.scenario, profile: config.profile, target: config.hosted ? 'hosted' : 'loopback',
    startedAt, elapsedSeconds: +elapsedSeconds.toFixed(2), virtualUsers: config.vus, completed,
    totals: metrics([...samples.values()].flat(), elapsedSeconds),
    operations: Object.fromEntries([...samples].map(([name, values]) => [name, metrics(values, elapsedSeconds)])),
    ...(config.scenario === 'contention' && { reservations: { accepted: state.accepted, rejected: state.rejected } }),
    failures, requestIds: matchReferences,
  };
}

async function main() {
  const { values } = parseArgs({ options: { help: { type: 'boolean' } } });
  if (values.help) {
    console.info('Configure LOAD_* environment variables. See docs/load-testing.md.');
    return;
  }
  let config;
  try { config = settings(process.env); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  try {
    const result = await run(config);
    console.info(JSON.stringify(result, null, 2));
    if (Object.keys(result.failures).length) process.exitCode = 1;
  } catch {
    console.error('The load test could not start. Verify the local fixture and configuration.');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
