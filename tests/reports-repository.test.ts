import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import type { Pool } from 'pg';
import type { Notification } from '../src/modules/notifications/types';
import {
  DuplicateReportError,
  PgReportStore,
  caseReports,
  reportNotifier,
  type NewReport,
  type ReportSources,
} from '../src/modules/reports';
import { createMigratedSchema } from './db-helpers';

const SERVER = '11111111-1111-4111-8111-111111111111';

const messageReport = (reporterId: string, messageId = 'm1'): NewReport => ({
  serverId: SERVER,
  reporterId,
  targetType: 'message',
  targetUserId: 'beto',
  message: { id: messageId, channelId: 'general', threadId: null, content: 'texto', attachmentCount: 1, createdAt: new Date('2026-12-01T10:00:00Z') },
  reason: 'insultos',
});

const userReport = (reporterId: string, targetUserId = 'beto', serverId = SERVER): NewReport => ({
  serverId,
  reporterId,
  targetType: 'user',
  targetUserId,
  message: null,
  reason: 'spam',
});

describe('PgReportStore', () => {
  let pool: Pool;
  let drop: () => Promise<void>;
  let store: PgReportStore;

  before(async () => {
    const db = await createMigratedSchema();
    pool = db.pool;
    drop = db.drop;
    store = new PgReportStore(pool);
  });

  after(async () => {
    await drop();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM reports');
    await pool.query('DELETE FROM notifications');
  });

  it('guarda el reporte con la copia del mensaje', async () => {
    const created = await store.create(messageReport('ana'));

    assert.strictEqual(created.status, 'pending');
    assert.deepStrictEqual(created.message, {
      id: 'm1',
      channelId: 'general',
      threadId: null,
      content: 'texto',
      attachmentCount: 1,
      createdAt: new Date('2026-12-01T10:00:00Z'),
    });
    assert.ok(await store.findPending(SERVER, 'ana', 'message', 'm1'));
  });

  it('CA 2: la base rechaza un segundo pendiente de la misma persona sobre lo mismo', async () => {
    await store.create(messageReport('ana'));
    await assert.rejects(store.create(messageReport('ana')), DuplicateReportError);
    await store.create(userReport('ana'));
    await assert.rejects(store.create(userReport('ana')), DuplicateReportError);

    // Otra persona, otro mensaje u otro servidor sí
    await store.create(messageReport('carla'));
    await store.create(messageReport('ana', 'm2'));
    await store.create(userReport('ana', 'beto', '22222222-2222-4222-8222-222222222222'));
  });

  it('revisado, deja reportar de nuevo; revisarlo otra vez no lo cambia', async () => {
    const first = await store.create(userReport('ana'));
    const reviewed = await store.review(SERVER, first.id, { status: 'dismissed', reviewerId: 'mod', note: null });
    assert.strictEqual(reviewed?.changed, true);
    assert.strictEqual(reviewed?.report.reviewedBy, 'mod');

    const again = await store.review(SERVER, first.id, { status: 'resolved', reviewerId: 'owner', note: 'x' });
    assert.strictEqual(again?.changed, false);
    assert.strictEqual(again?.report.status, 'dismissed');

    await store.create(userReport('ana'));
    assert.strictEqual(await store.review('22222222-2222-4222-8222-222222222222', first.id, { status: 'resolved', reviewerId: 'x', note: null }), null);
    assert.strictEqual(await store.review(SERVER, 'no-es-uuid', { status: 'resolved', reviewerId: 'x', note: null }), null);
  });

  it('lista por estado, del más nuevo al más viejo, con el contador de pendientes y paginado', async () => {
    const a = await store.create(userReport('ana', 'u1'));
    await store.create(userReport('ana', 'u2'));
    await store.create(userReport('ana', 'u3'));
    await store.review(SERVER, a.id, { status: 'resolved', reviewerId: 'mod', note: null });

    const pending = await store.list(SERVER, { status: 'pending', limit: 1 });
    assert.strictEqual(pending.pendingCount, 2);
    assert.strictEqual(pending.items.length, 1);
    assert.ok(pending.nextCursor);
    const next = await store.list(SERVER, { status: 'pending', limit: 1, before: pending.nextCursor as string });
    assert.strictEqual(next.items.length, 1);
    assert.notStrictEqual(next.items[0].id, pending.items[0].id);

    assert.strictEqual((await store.list(SERVER, { status: null, limit: 50 })).items.length, 3);
    assert.strictEqual((await store.list(SERVER, { status: 'resolved', limit: 50 })).items[0].id, a.id);

    // Quien es el reportado no ve los suyos (ni cuentan como pendientes para él)
    const asU2 = await store.list(SERVER, { status: 'pending', limit: 50, viewerId: 'u2' });
    assert.deepStrictEqual(asU2.items.map((r) => r.targetUserId), ['u3']);
    assert.strictEqual(asU2.pendingCount, 1);
  });

  it('nadie revisa un reporte sobre sí mismo; cuenta los reportes recientes de cada uno', async () => {
    const aboutMod = await store.create(userReport('ana', 'mod'));
    assert.strictEqual(await store.review(SERVER, aboutMod.id, { status: 'dismissed', reviewerId: 'mod', note: null }), null);
    assert.strictEqual((await store.review(SERVER, aboutMod.id, { status: 'resolved', reviewerId: 'owner', note: null }))?.changed, true);

    await store.create(userReport('ana', 'otro'));
    assert.strictEqual(await store.countRecent(SERVER, 'ana', new Date(Date.now() - 60_000)), 2);
    assert.strictEqual(await store.countRecent(SERVER, 'beto', new Date(Date.now() - 60_000)), 0);
  });

  it('expediente: los que recibió un usuario en cualquier servidor, y los de un servidor', async () => {
    await store.create(userReport('ana', 'beto'));
    await store.create(userReport('carla', 'beto', '22222222-2222-4222-8222-222222222222'));
    await store.create(userReport('ana', 'otro'));

    const ofUser = await caseReports(pool, { userId: 'beto' });
    assert.deepStrictEqual(ofUser.summary, { total: 2, pending: 2 });
    const ofServer = await caseReports(pool, { serverId: SERVER });
    assert.strictEqual(ofServer.summary.total, 2);
  });

  it('el aviso llega a los moderadores menos a quien reportó, con motivo report', async () => {
    const created = await store.create(messageReport('mod'));
    const delivered: Notification[] = [];
    const sources = {
      moderatorIds: async () => ({ status: 'ok' as const, data: ['owner', 'mod'] }),
    } as unknown as ReportSources;

    await reportNotifier({ pool, sources, deliver: (n) => delivered.push(...n) })(created);

    assert.deepStrictEqual(delivered.map((n) => n.userId), ['owner']);
    assert.strictEqual(delivered[0].reason, 'report');
    assert.strictEqual(delivered[0].messageId, created.id);
    assert.strictEqual(delivered[0].channelId, 'general');
    assert.strictEqual(delivered[0].preview, 'insultos');
  });

  it('al moderador reportado no le llega el aviso (no se entera de quién lo reportó)', async () => {
    const created = await store.create(userReport('ana', 'mod'));
    const delivered: Notification[] = [];
    const sources = {
      moderatorIds: async () => ({ status: 'ok' as const, data: ['owner', 'mod'] }),
    } as unknown as ReportSources;

    await reportNotifier({ pool, sources, deliver: (n) => delivered.push(...n) })(created);

    assert.deepStrictEqual(delivered.map((n) => n.userId), ['owner']);
    assert.strictEqual(delivered[0].channelId, '');
  });
});
