import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import type { Pool } from 'pg';
import { insertAuditLog, type AuditAction, type AuditCategory } from '../src/modules/audit';
import { initAuditDatabase } from '../src/modules/audit/schema';
import { CASE_HISTORY_LIMIT, pgModerationHistory } from '../src/modules/cases';
import { createTestSchema } from './db-helpers';

const SERVER_A = '00000000-0000-4000-8000-00000000000a';
const SERVER_B = '00000000-0000-4000-8000-00000000000b';

describe('pgModerationHistory (expedientes)', () => {
  let pool: Pool;
  let drop: () => Promise<void>;

  before(async () => {
    const db = await createTestSchema();
    pool = db.pool;
    drop = db.drop;
    await initAuditDatabase(pool);
  });

  after(async () => {
    await drop();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM server_audit_logs');
  });

  let seq = 0;
  const log = (serverId: string, action: AuditAction, targetId: string | null, category: AuditCategory = 'members') =>
    insertAuditLog(pool, {
      eventId: `evt-${++seq}`,
      serverId,
      category,
      action,
      actorId: 'mod-1',
      targetId,
      reason: 'motivo',
    });

  it('usuario: las sanciones que recibió en cualquier servidor, sin las acciones que no son de moderación', async () => {
    await log(SERVER_A, 'MEMBER_BAN_ADD', 'u1');
    await log(SERVER_B, 'MEMBER_KICK', 'u1');
    await log(SERVER_B, 'MEMBER_MUTE', 'u1');
    await log(SERVER_B, 'MESSAGE_DELETE', 'u1', 'messages');
    await log(SERVER_A, 'MEMBER_ROLE_ASSIGN', 'u1'); // no es moderación
    await log(SERVER_A, 'MEMBER_BAN_ADD', 'u2'); // otro usuario

    const history = await pgModerationHistory(pool)({ userId: 'u1' });

    assert.deepStrictEqual(history.summary, { bans: 1, kicks: 1, mutes: 1, deletedMessages: 1 });
    assert.strictEqual(history.items.length, 4);
    assert.strictEqual(history.hasMore, false);
    assert.ok(history.items.every((i) => i.targetId === 'u1'));
    assert.deepStrictEqual(new Set(history.items.map((i) => i.serverId)), new Set([SERVER_A, SERVER_B]));
  });

  it('servidor: la moderación hecha en ese servidor, a cualquier usuario', async () => {
    await log(SERVER_A, 'MEMBER_BAN_ADD', 'u1');
    await log(SERVER_A, 'MEMBER_BAN_REMOVE', 'u1');
    await log(SERVER_A, 'MEMBER_KICK', 'u2');
    await log(SERVER_A, 'CHANNEL_CREATE', null, 'channels'); // no es moderación
    await log(SERVER_B, 'MEMBER_KICK', 'u3'); // otro servidor

    const history = await pgModerationHistory(pool)({ serverId: SERVER_A });

    assert.deepStrictEqual(history.summary, { bans: 1, kicks: 1, mutes: 0, deletedMessages: 0 });
    assert.deepStrictEqual(history.items.map((i) => i.action).sort(), ['MEMBER_BAN_ADD', 'MEMBER_BAN_REMOVE', 'MEMBER_KICK']);
    assert.match(history.items[0].createdAt, /Z$/);
  });

  it(`corta el historial en ${CASE_HISTORY_LIMIT} pero el resumen cuenta todo`, async () => {
    for (let i = 0; i < CASE_HISTORY_LIMIT + 2; i++) await log(SERVER_A, 'MEMBER_MUTE', 'u9');

    const history = await pgModerationHistory(pool)({ userId: 'u9' });

    assert.strictEqual(history.items.length, CASE_HISTORY_LIMIT);
    assert.strictEqual(history.hasMore, true);
    assert.strictEqual(history.summary.mutes, CASE_HISTORY_LIMIT + 2);
  });

  it('sin historial: todo en 0', async () => {
    const history = await pgModerationHistory(pool)({ userId: 'nadie' });

    assert.deepStrictEqual(history, {
      summary: { bans: 0, kicks: 0, mutes: 0, deletedMessages: 0 },
      items: [],
      hasMore: false,
    });
  });
});
