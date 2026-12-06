import { test } from 'node:test';
import assert from 'node:assert';
import buildApp from '../src/app';
import type { FetchFn } from '../src/modules/metrics';
import {
  DuplicateReportError,
  type NewReport,
  type Report,
  type ReportPage,
  type ReportStatus,
  type ReportStore,
  type ReportTargetType,
} from '../src/modules/reports';
import { fakeMonitor } from './status-helpers';

const UNREACHABLE_DB = 'postgresql://postgres:password@127.0.0.1:1/notification_db';
const ENV = { CHAT_ENGINE_URL: 'http://chat.test', CORE_SERVICE_URL: 'http://core.test', AUTH_SERVICE_URL: 'http://auth.test' };
const SERVER = '11111111-1111-4111-8111-111111111111';
const OTHER_SERVER = '22222222-2222-4222-8222-222222222222';
const URL_BASE = `/api/v1/servers/${SERVER}/reports`;
const as = (userId: string) => ({ 'x-user-id': userId });

/** Store en memoria con las mismas reglas que Postgres (un pendiente por persona y contenido). */
class MemoryStore implements ReportStore {
  reports: Report[] = [];
  private seq = 0;

  async create(report: NewReport): Promise<Report> {
    const key = report.message?.id ?? report.targetUserId;
    if (await this.findPending(report.serverId, report.reporterId, report.targetType, key)) throw new DuplicateReportError();
    const created: Report = {
      ...report,
      id: `00000000-0000-4000-8000-${String(++this.seq).padStart(12, '0')}`,
      status: 'pending',
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: null,
      createdAt: new Date(Date.now() + this.seq),
    };
    this.reports.push(created);
    return created;
  }

  async findPending(serverId: string, reporterId: string, targetType: ReportTargetType, targetKey: string) {
    return (
      this.reports.find(
        (r) =>
          r.serverId === serverId &&
          r.reporterId === reporterId &&
          r.targetType === targetType &&
          (r.message?.id ?? r.targetUserId) === targetKey &&
          r.status === 'pending',
      ) ?? null
    );
  }

  async countRecent(serverId: string, reporterId: string, since: Date) {
    return this.reports.filter((r) => r.serverId === serverId && r.reporterId === reporterId && r.createdAt > since).length;
  }

  async list(serverId: string, options: { status: ReportStatus | null; limit: number; viewerId?: string }): Promise<ReportPage> {
    const visible = this.reports.filter((r) => r.serverId === serverId && r.targetUserId !== options.viewerId);
    const items = visible
      .filter((r) => !options.status || r.status === options.status)
      .reverse()
      .slice(0, options.limit);
    return {
      items,
      pendingCount: visible.filter((r) => r.status === 'pending').length,
      nextCursor: null,
    };
  }

  async review(serverId: string, id: string, change: { status: 'resolved' | 'dismissed'; reviewerId: string; note: string | null }) {
    const report = this.reports.find((r) => r.id === id && r.serverId === serverId && r.targetUserId !== change.reviewerId);
    if (!report) return null;
    if (report.status !== 'pending') return { report, changed: false };
    Object.assign(report, { status: change.status, reviewedBy: change.reviewerId, reviewedAt: new Date(), reviewNote: change.note });
    return { report, changed: true };
  }
}

/** Miembros del servidor: quién modera y quién no. */
const MEMBERS: Record<string, { moderator: boolean }> = {
  owner: { moderator: true },
  mod: { moderator: true },
  ana: { moderator: false },
  beto: { moderator: false },
};

const MESSAGES: Record<string, { channelId: string; authorId: string; isDeleted?: boolean; isSystem?: boolean }> = {
  m1: { channelId: 'general', authorId: 'beto' },
  own: { channelId: 'general', authorId: 'ana' },
  deleted: { channelId: 'general', authorId: 'beto', isDeleted: true },
  private: { channelId: 'secreto', authorId: 'beto' },
  elsewhere: { channelId: 'otro-canal', authorId: 'beto' },
  dm: { channelId: 'dm-0123456789abcdef01234567', authorId: 'beto' },
};

function json(body: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
}

interface Options {
  coreDown?: boolean;
  chatDown?: boolean;
  moderatorIdsDown?: boolean;
}

function fakeFetch(opts: Options) {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.host === 'chat.test') {
      if (opts.chatDown) throw new TypeError('fetch failed');
      const id = url.pathname.split('/').pop() as string;
      const m = MESSAGES[id];
      if (!m) return json({}, 404);
      return json({
        id,
        channelId: m.channelId,
        threadId: null,
        authorId: m.authorId,
        content: m.isDeleted ? '' : `texto de ${id}`,
        attachmentCount: 0,
        isDeleted: m.isDeleted === true,
        isSystem: m.isSystem === true,
        createdAt: '2026-12-01T10:00:00.000Z',
      });
    }
    if (opts.coreDown) throw new TypeError('fetch failed');
    const permissions = url.pathname.match(/^\/internal\/servers\/([^/]+)\/members\/([^/]+)\/permissions$/);
    if (permissions) {
      if (permissions[1] !== SERVER) return json({}, 404);
      const member = MEMBERS[decodeURIComponent(permissions[2])];
      if (!member) return json({ detail: 'User is not a member of this server' }, 403);
      return json({ is_owner: permissions[2] === 'owner', can_moderate: member.moderator, permissions_bitmask: 0 });
    }
    const access = url.pathname.match(/^\/internal\/channels\/([^/]+)\/access$/);
    if (access) {
      if (access[1] === 'secreto') return json({}, 403);
      if (access[1].startsWith('dm-')) return json({}, 404);
      return json({ server_id: access[1] === 'otro-canal' ? OTHER_SERVER : SERVER, can_send: true });
    }
    if (url.pathname === `/internal/servers/${SERVER}/moderator-ids`) {
      if (opts.moderatorIdsDown) return json({}, 500);
      return json({ server_id: SERVER, user_ids: ['owner', 'mod'] });
    }
    return json({}, 404);
  }) as FetchFn;
}

async function appWith(opts: Options = {}) {
  const store = new MemoryStore();
  const app = buildApp({
    databaseUrl: UNREACHABLE_DB,
    env: ENV,
    statusMonitor: fakeMonitor(new Map()).monitor,
    logger: false,
    metricsFetch: fakeFetch(opts),
    metricsTimeoutMs: 200,
    reportStore: store,
  });
  await app.ready();
  return { app, store };
}

const report = (app: Awaited<ReturnType<typeof appWith>>['app'], userId: string, payload: object) =>
  app.inject({ method: 'POST', url: URL_BASE, headers: as(userId), payload });

test('POST: 401 sin identidad', async () => {
  const { app } = await appWith();
  const res = await app.inject({ method: 'POST', url: URL_BASE, payload: { targetType: 'user', userId: 'beto', reason: 'x' } });
  assert.strictEqual(res.statusCode, 401);
  await app.close();
});

test('CA 1: un miembro reporta un mensaje; queda pendiente con la copia del mensaje y su autor', async () => {
  const { app, store } = await appWith();
  const res = await report(app, 'ana', { targetType: 'message', messageId: 'm1', reason: '  me insultó  ' });

  assert.strictEqual(res.statusCode, 201, res.body);
  const body = res.json();
  assert.strictEqual(body.targetType, 'message');
  assert.strictEqual(body.targetUserId, 'beto');
  assert.strictEqual(body.messageId, 'm1');
  assert.strictEqual(body.reason, 'me insultó');
  assert.strictEqual(body.status, 'pending');
  assert.strictEqual(store.reports[0].message?.content, 'texto de m1');
  assert.strictEqual(store.reports[0].message?.channelId, 'general');
  await app.close();
});

test('CA 1: un miembro reporta a otro miembro', async () => {
  const { app, store } = await appWith();
  const res = await report(app, 'ana', { targetType: 'user', userId: 'beto', reason: 'spam por privado' });

  assert.strictEqual(res.statusCode, 201, res.body);
  assert.strictEqual(store.reports[0].targetUserId, 'beto');
  assert.strictEqual(store.reports[0].message, null);
  await app.close();
});

test('CA 2: el mismo mensaje o usuario otra vez, con uno pendiente, es 409 y no crea otro', async () => {
  const { app, store } = await appWith();
  await report(app, 'ana', { targetType: 'message', messageId: 'm1', reason: 'uno' });
  const again = await report(app, 'ana', { targetType: 'message', messageId: 'm1', reason: 'dos' });
  assert.strictEqual(again.statusCode, 409);
  assert.strictEqual(again.json().detail, 'Ya tenés un reporte pendiente sobre este mensaje.');

  await report(app, 'ana', { targetType: 'user', userId: 'beto', reason: 'uno' });
  const againUser = await report(app, 'ana', { targetType: 'user', userId: 'beto', reason: 'dos' });
  assert.strictEqual(againUser.statusCode, 409);
  assert.strictEqual(againUser.json().detail, 'Ya tenés un reporte pendiente sobre este usuario.');
  assert.strictEqual(store.reports.length, 2);
  await app.close();
});

test('CA 2: otra persona puede reportar lo mismo, y uno ya revisado se puede volver a reportar', async () => {
  const { app, store } = await appWith();
  await report(app, 'ana', { targetType: 'message', messageId: 'm1', reason: 'uno' });
  assert.strictEqual((await report(app, 'mod', { targetType: 'message', messageId: 'm1', reason: 'yo también' })).statusCode, 201);

  store.reports[0].status = 'dismissed';
  assert.strictEqual((await report(app, 'ana', { targetType: 'message', messageId: 'm1', reason: 'de nuevo' })).statusCode, 201);
  await app.close();
});

test('validaciones: motivo, tipo y lo propio', async () => {
  const { app } = await appWith();
  const cases: Array<[object, string]> = [
    [{ targetType: 'user', userId: 'beto', reason: '   ' }, 'reason'],
    [{ targetType: 'user', userId: 'beto', reason: 'x'.repeat(501) }, 'reason'],
    [{ targetType: 'canal', reason: 'x' }, 'targetType'],
    [{ targetType: 'message', reason: 'x' }, 'messageId'],
    [{ targetType: 'user', reason: 'x' }, 'userId'],
    [{ targetType: 'user', userId: 'ana', reason: 'x' }, 'userId'],
    [{ targetType: 'message', messageId: 'own', reason: 'x' }, 'messageId'],
  ];
  for (const [payload, field] of cases) {
    const res = await report(app, 'ana', payload);
    assert.strictEqual(res.statusCode, 400, JSON.stringify(payload));
    assert.strictEqual(res.json().errors[0].field, field);
  }
  await app.close();
});

test('403 si no es miembro; 404 si el servidor no existe', async () => {
  const { app } = await appWith();
  assert.strictEqual((await report(app, 'intruso', { targetType: 'user', userId: 'beto', reason: 'x' })).statusCode, 403);
  const other = await app.inject({
    method: 'POST',
    url: `/api/v1/servers/${OTHER_SERVER}/reports`,
    headers: as('ana'),
    payload: { targetType: 'user', userId: 'beto', reason: 'x' },
  });
  assert.strictEqual(other.statusCode, 404);
  await app.close();
});

test('404 para un mensaje que no existe, borrado, de un canal que no ve, de otro servidor o de un DM', async () => {
  const { app, store } = await appWith();
  for (const messageId of ['nope', 'deleted', 'private', 'elsewhere', 'dm']) {
    const res = await report(app, 'ana', { targetType: 'message', messageId, reason: 'x' });
    assert.strictEqual(res.statusCode, 404, messageId);
  }
  assert.strictEqual((await report(app, 'ana', { targetType: 'user', userId: 'desconocido', reason: 'x' })).statusCode, 404);
  assert.strictEqual(store.reports.length, 0);
  await app.close();
});

test('503 si Server-Roles o Chat no responden (no se guarda nada)', async () => {
  const core = await appWith({ coreDown: true });
  assert.strictEqual((await report(core.app, 'ana', { targetType: 'user', userId: 'beto', reason: 'x' })).statusCode, 503);
  await core.app.close();

  const chat = await appWith({ chatDown: true });
  assert.strictEqual((await report(chat.app, 'ana', { targetType: 'message', messageId: 'm1', reason: 'x' })).statusCode, 503);
  assert.strictEqual(chat.store.reports.length, 0);
  await chat.app.close();
});

test('si no se puede avisar a los moderadores, el reporte se guarda igual', async () => {
  const { app, store } = await appWith({ moderatorIdsDown: true });
  const res = await report(app, 'ana', { targetType: 'user', userId: 'beto', reason: 'x' });
  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual(store.reports.length, 1);
  await app.close();
});

test('GET: los moderadores ven la cola (pendientes por defecto) con la copia del mensaje; los demás, 403', async () => {
  const { app } = await appWith();
  await report(app, 'ana', { targetType: 'message', messageId: 'm1', reason: 'insultos' });
  await report(app, 'ana', { targetType: 'user', userId: 'beto', reason: 'spam' });

  const res = await app.inject({ method: 'GET', url: URL_BASE, headers: as('mod') });
  assert.strictEqual(res.statusCode, 200);
  const body = res.json();
  assert.strictEqual(body.pendingCount, 2);
  assert.strictEqual(body.items.length, 2);
  const messageReport = body.items.find((r: { targetType: string }) => r.targetType === 'message');
  assert.strictEqual(messageReport.reporterId, 'ana');
  assert.strictEqual(messageReport.message.content, 'texto de m1');

  assert.strictEqual((await app.inject({ method: 'GET', url: URL_BASE, headers: as('ana') })).statusCode, 403);
  assert.strictEqual((await app.inject({ method: 'GET', url: URL_BASE })).statusCode, 401);
  assert.strictEqual((await app.inject({ method: 'GET', url: `${URL_BASE}?status=otro`, headers: as('mod') })).statusCode, 400);
  await app.close();
});

test('PATCH: un moderador resuelve o descarta; un reporte ya revisado es 409', async () => {
  const { app, store } = await appWith();
  await report(app, 'ana', { targetType: 'user', userId: 'beto', reason: 'spam' });
  const id = store.reports[0].id;
  const patch = (userId: string, payload: object) =>
    app.inject({ method: 'PATCH', url: `${URL_BASE}/${id}`, headers: as(userId), payload });

  assert.strictEqual((await patch('ana', { status: 'resolved' })).statusCode, 403);
  assert.strictEqual((await patch('mod', { status: 'pending' })).statusCode, 400);

  const ok = await patch('mod', { status: 'resolved', note: 'lo expulsé' });
  assert.strictEqual(ok.statusCode, 200);
  assert.strictEqual(ok.json().status, 'resolved');
  assert.strictEqual(ok.json().reviewedBy, 'mod');
  assert.strictEqual(ok.json().reviewNote, 'lo expulsé');

  assert.strictEqual((await patch('owner', { status: 'dismissed' })).statusCode, 409);
  const missing = await app.inject({
    method: 'PATCH',
    url: `${URL_BASE}/00000000-0000-4000-8000-999999999999`,
    headers: as('mod'),
    payload: { status: 'dismissed' },
  });
  assert.strictEqual(missing.statusCode, 404);
  await app.close();
});

test('un moderador reportado no ve los reportes sobre él ni los puede revisar', async () => {
  const { app, store } = await appWith();
  await report(app, 'ana', { targetType: 'user', userId: 'mod', reason: 'abusa del ban' });
  await report(app, 'ana', { targetType: 'user', userId: 'beto', reason: 'spam' });
  const aboutMod = store.reports[0].id;

  const queue = (await app.inject({ method: 'GET', url: URL_BASE, headers: as('mod') })).json();
  assert.deepStrictEqual(queue.items.map((r: { targetUserId: string }) => r.targetUserId), ['beto']);
  assert.strictEqual(queue.pendingCount, 1);

  const own = await app.inject({
    method: 'PATCH',
    url: `${URL_BASE}/${aboutMod}`,
    headers: as('mod'),
    payload: { status: 'dismissed' },
  });
  assert.strictEqual(own.statusCode, 404);
  assert.strictEqual(store.reports[0].status, 'pending');

  // El dueño sí lo ve y lo revisa
  const byOwner = await app.inject({
    method: 'PATCH',
    url: `${URL_BASE}/${aboutMod}`,
    headers: as('owner'),
    payload: { status: 'resolved' },
  });
  assert.strictEqual(byOwner.statusCode, 200);
  await app.close();
});

test('429 después de 10 reportes seguidos de la misma persona en el servidor', async () => {
  const { app, store } = await appWith();
  for (let i = 0; i < 10; i++) {
    store.reports.push({
      id: `00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`,
      serverId: SERVER,
      reporterId: 'ana',
      targetType: 'user',
      targetUserId: `u${i}`,
      message: null,
      reason: 'x',
      status: 'pending',
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: null,
      createdAt: new Date(),
    });
  }
  const res = await report(app, 'ana', { targetType: 'user', userId: 'beto', reason: 'uno más' });
  assert.strictEqual(res.statusCode, 429);
  assert.ok(res.headers['retry-after']);
  assert.strictEqual(store.reports.length, 10);
  // Otra persona sí puede
  assert.strictEqual((await report(app, 'beto', { targetType: 'user', userId: 'ana', reason: 'x' })).statusCode, 201);
  await app.close();
});
