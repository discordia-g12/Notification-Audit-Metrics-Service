import { test } from 'node:test';
import assert from 'node:assert';
import buildApp from '../src/app';
import type { ModerationHistory, ModerationHistoryFn, ModerationSubject } from '../src/modules/cases';
import type { CaseReports } from '../src/modules/reports';
import type { FetchFn } from '../src/modules/metrics';
import { fakeMonitor } from './status-helpers';

const UNREACHABLE_DB = 'postgresql://postgres:password@127.0.0.1:1/notification_db';
const STAFF = { 'x-user-role': 'staff', 'x-user-id': 'auth0|staff' };
const ENV = {
  AUTH_SERVICE_URL: 'http://auth.test',
  CHAT_ENGINE_URL: 'http://chat.test',
  CORE_SERVICE_URL: 'http://core.test',
};
const SERVER_ID = '11111111-1111-4111-8111-111111111111';

type Handler = (url: URL, init?: RequestInit) => Promise<Response>;

function json(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
}

const ACCOUNT = {
  user_id: 'auth0|u1',
  username: 'lucia',
  display_name: 'Lucía',
  email: 'lucia@example.com',
  is_suspended: true,
  suspended_at: '2026-11-30T10:00:00',
  suspended_by: 'auth0|staff',
  suspension_reason: 'spam',
  created_at: '2026-01-02T03:04:05',
};

const USER_SERVERS = {
  user_id: 'auth0|u1',
  servers: [
    {
      id: SERVER_ID,
      name: 'Club',
      icon_url: null,
      is_owner: true,
      joined_at: '2026-02-01T00:00:00',
      member_count: 12,
      is_suspended: false,
    },
  ],
};

const USER_ACTIVITY = {
  userId: 'auth0|u1',
  messages: 40,
  deletedMessages: 3,
  channels: 4,
  directMessages: 2,
  lastMessageAt: '2026-12-05T22:00:00.000Z',
};

const SERVER_SUMMARY = {
  id: SERVER_ID,
  name: 'Club',
  description: null,
  owner_id: 'auth0|u1',
  icon_url: null,
  member_count: 12,
  boost_level: 2,
  created_at: '2026-02-01T00:00:00',
  is_suspended: false,
  suspended_at: null,
  suspended_by: null,
  suspension_reason: null,
};

const HISTORY: ModerationHistory = {
  summary: { bans: 1, kicks: 0, mutes: 0, deletedMessages: 0 },
  items: [
    {
      id: 'a1',
      serverId: SERVER_ID,
      action: 'MEMBER_BAN_ADD',
      actorId: 'mod-1',
      targetId: 'auth0|u1',
      reason: 'spam',
      createdAt: '2026-11-30T09:00:00.000Z',
    },
  ],
  hasMore: false,
};

const REPORTS: CaseReports = {
  summary: { total: 2, pending: 1 },
  items: [
    {
      id: 'r1',
      serverId: SERVER_ID,
      reporterId: 'auth0|u2',
      targetType: 'message',
      targetUserId: 'auth0|u1',
      message: {
        id: 'm1',
        channelId: 'c1',
        threadId: null,
        content: 'texto reportado',
        attachmentCount: 0,
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
      },
      reason: 'insultos',
      status: 'pending',
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: null,
      createdAt: new Date('2026-12-01T11:00:00.000Z'),
    },
  ],
  hasMore: false,
};

/** Todo responde bien; cada test pisa lo que quiere romper. */
const ok: Record<string, Handler> = {
  'auth.test': (url) =>
    url.pathname.startsWith('/internal/users/') ? json(ACCOUNT) : json({ detail: 'no' }, 404),
  'core.test': (url) => {
    if (url.pathname.endsWith('/servers')) return json(USER_SERVERS);
    if (url.pathname.endsWith('/summary')) return json(SERVER_SUMMARY);
    if (url.pathname.startsWith('/internal/metrics/servers/')) {
      return json({ channelIds: ['c1'], newMembers: 2, dailyNewMembers: [] });
    }
    return json({}, 404);
  },
  'chat.test': (url) => {
    if (url.pathname.startsWith('/internal/metrics/users/')) return json(USER_ACTIVITY);
    if (url.pathname === '/internal/metrics/messages') return json({ messages: 100, activeUsers: 5, daily: [] });
    return json({}, 404);
  },
};

async function appWith(
  overrides: Partial<Record<string, Handler>> = {},
  moderationHistory: ModerationHistoryFn = async () => HISTORY,
  caseReports: (subject: ModerationSubject) => Promise<CaseReports> = async () => REPORTS,
) {
  const calls: URL[] = [];
  const handlers = { ...ok, ...overrides };
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url);
    const handler = handlers[url.host];
    if (!handler) throw new TypeError('fetch failed');
    return handler(url, init);
  }) as FetchFn;
  const subjects: ModerationSubject[] = [];
  const app = buildApp({
    databaseUrl: UNREACHABLE_DB,
    env: ENV,
    statusMonitor: fakeMonitor(new Map()).monitor,
    logger: false,
    metricsFetch: fetchFn,
    metricsTimeoutMs: 200,
    moderationHistory: async (subject) => {
      subjects.push(subject);
      return moderationHistory(subject);
    },
    caseReports,
  });
  await app.ready();
  return { app, calls, subjects };
}

const USER_URL = `/api/v1/admin/cases/users/${encodeURIComponent('auth0|u1')}`;
const SERVER_URL = `/api/v1/admin/cases/servers/${SERVER_ID}`;

for (const url of [USER_URL, SERVER_URL]) {
  test(`${url}: 401 sin identidad, 403 sin rol staff`, async () => {
    const { app, calls } = await appWith();
    const noId = await app.inject({ method: 'GET', url, headers: { 'x-user-role': 'staff' } });
    assert.strictEqual(noId.statusCode, 401);
    const user = await app.inject({ method: 'GET', url, headers: { 'x-user-role': 'user', 'x-user-id': 'auth0|u' } });
    assert.strictEqual(user.statusCode, 403);
    assert.match(String(user.headers['content-type']), /^application\/problem\+json/);
    assert.strictEqual(calls.length, 0);
    await app.close();
  });
}

test('expediente de usuario: junta cuenta, servidores, actividad y moderación', async () => {
  const { app, calls, subjects } = await appWith();
  const res = await app.inject({ method: 'GET', url: `${USER_URL}?days=7`, headers: STAFF });

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.headers['cache-control'], 'no-store');
  const body = res.json();
  assert.strictEqual(body.userId, 'auth0|u1');
  assert.strictEqual(body.partial, false);
  assert.deepStrictEqual(body.account, {
    userId: 'auth0|u1',
    username: 'lucia',
    displayName: 'Lucía',
    email: 'lucia@example.com',
    createdAt: '2026-01-02T03:04:05Z',
    isSuspended: true,
    suspendedAt: '2026-11-30T10:00:00Z',
    suspendedBy: 'auth0|staff',
    suspensionReason: 'spam',
  });
  assert.deepStrictEqual(body.servers, [
    {
      id: SERVER_ID,
      name: 'Club',
      iconUrl: null,
      isOwner: true,
      joinedAt: '2026-02-01T00:00:00Z',
      memberCount: 12,
      isSuspended: false,
    },
  ]);
  assert.strictEqual(body.activity.messages, 40);
  assert.strictEqual(body.activity.directMessages, 2);
  assert.strictEqual(new Date(body.activity.to).getTime() - new Date(body.activity.from).getTime(), 7 * 86_400_000);
  assert.deepStrictEqual(body.moderation, HISTORY);
  assert.deepStrictEqual(body.reports.summary, { total: 2, pending: 1 });
  assert.strictEqual(body.reports.items[0].reason, 'insultos');
  assert.strictEqual(body.reports.items[0].message.content, 'texto reportado');
  assert.strictEqual(body.reports.items[0].createdAt, '2026-12-01T11:00:00.000Z');
  assert.deepStrictEqual(subjects, [{ userId: 'auth0|u1' }]);
  // El id va escapado en las URLs internas
  assert.ok(calls.some((u) => u.host === 'chat.test' && u.pathname === '/internal/metrics/users/auth0%7Cu1'));
  await app.close();
});

test('expediente de usuario: un alias se resuelve al id canónico antes de consultar lo demás', async () => {
  const { app, calls, subjects } = await appWith();
  const res = await app.inject({ method: 'GET', url: '/api/v1/admin/cases/users/lucia', headers: STAFF });

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.json().userId, 'auth0|u1');
  assert.deepStrictEqual(subjects, [{ userId: 'auth0|u1' }]);
  assert.ok(calls.some((u) => u.host === 'core.test' && u.pathname === '/internal/users/auth0%7Cu1/servers'));
  await app.close();
});

test('expediente de usuario: 404 si Auth no lo conoce', async () => {
  const { app, calls } = await appWith({ 'auth.test': () => json({ detail: 'User not found.' }, 404) });
  const res = await app.inject({ method: 'GET', url: USER_URL, headers: STAFF });

  assert.strictEqual(res.statusCode, 404);
  assert.strictEqual(res.json().detail, 'User not found');
  assert.ok(calls.every((u) => u.host === 'auth.test'));
  await app.close();
});

test('expediente de usuario: si una fuente falla, esa parte va en null y sale partial', async () => {
  const { app } = await appWith(
    {
      'auth.test': () => json({}, 503),
      'chat.test': (_url, init) =>
        new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))),
    },
    async () => {
      throw new Error('db down');
    },
    async () => {
      throw new Error('db down');
    },
  );
  const res = await app.inject({ method: 'GET', url: USER_URL, headers: STAFF });

  assert.strictEqual(res.statusCode, 200);
  const body = res.json();
  assert.strictEqual(body.partial, true);
  assert.strictEqual(body.account, null);
  assert.strictEqual(body.activity, null);
  assert.strictEqual(body.moderation, null);
  assert.strictEqual(body.reports, null);
  assert.strictEqual(body.servers.length, 1);
  await app.close();
});

test('expediente de usuario: 400 con days fuera de rango', async () => {
  const { app } = await appWith();
  for (const days of ['0', '367', 'x']) {
    const res = await app.inject({ method: 'GET', url: `${USER_URL}?days=${days}`, headers: STAFF });
    assert.strictEqual(res.statusCode, 400, days);
    assert.strictEqual(res.json().errors[0].field, 'days');
  }
  await app.close();
});

test('expediente de servidor: resumen, actividad y moderación', async () => {
  const { app, subjects } = await appWith();
  const res = await app.inject({ method: 'GET', url: SERVER_URL, headers: STAFF });

  assert.strictEqual(res.statusCode, 200);
  const body = res.json();
  assert.strictEqual(body.partial, false);
  assert.strictEqual(body.server.ownerId, 'auth0|u1');
  assert.strictEqual(body.server.boostLevel, 2);
  assert.strictEqual(body.server.createdAt, '2026-02-01T00:00:00Z');
  assert.strictEqual(body.activity.messagesSent, 100);
  assert.strictEqual(body.activity.newMembers, 2);
  assert.deepStrictEqual(body.moderation, HISTORY);
  assert.deepStrictEqual(body.reports.summary, { total: 2, pending: 1 });
  assert.deepStrictEqual(subjects, [{ serverId: SERVER_ID }]);
  await app.close();
});

test('expediente de servidor: 400 si el id no es UUID, 404 si no existe, 503 si Server-Roles no responde', async () => {
  const bad = await appWith();
  const res400 = await bad.app.inject({ method: 'GET', url: '/api/v1/admin/cases/servers/nope', headers: STAFF });
  assert.strictEqual(res400.statusCode, 400);
  await bad.app.close();

  const missing = await appWith({ 'core.test': () => json({ detail: 'Server not found.' }, 404) });
  const res404 = await missing.app.inject({ method: 'GET', url: SERVER_URL, headers: STAFF });
  assert.strictEqual(res404.statusCode, 404);
  await missing.app.close();

  const down = await appWith({ 'core.test': () => json({}, 500) });
  const res503 = await down.app.inject({ method: 'GET', url: SERVER_URL, headers: STAFF });
  assert.strictEqual(res503.statusCode, 503);
  await down.app.close();
});

test('expediente de servidor: si Chat falla, la actividad sale partial', async () => {
  const { app } = await appWith({
    'chat.test': () => json({}, 500),
  });
  const res = await app.inject({ method: 'GET', url: SERVER_URL, headers: STAFF });

  assert.strictEqual(res.statusCode, 200);
  const body = res.json();
  assert.strictEqual(body.partial, true);
  assert.strictEqual(body.activity.messagesSent, null);
  assert.strictEqual(body.activity.newMembers, 2);
  await app.close();
});
