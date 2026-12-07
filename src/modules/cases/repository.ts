import type { Pool } from 'pg';

/** Las acciones de moderación del registro de auditoría de los servidores que entran en un expediente. */
export const MODERATION_ACTIONS = [
  'MEMBER_BAN_ADD',
  'MEMBER_BAN_REMOVE',
  'MEMBER_KICK',
  'MEMBER_MUTE',
  'MEMBER_UNMUTE',
  'MESSAGE_DELETE',
] as const;

export type ModerationAction = (typeof MODERATION_ACTIONS)[number];

/** Cuántas entradas trae el historial; el resumen cuenta todas. */
export const CASE_HISTORY_LIMIT = 50;

export interface ModerationEntry {
  id: string;
  serverId: string;
  action: ModerationAction;
  actorId: string;
  targetId: string | null;
  reason: string | null;
  createdAt: string;
}

export interface ModerationSummary {
  bans: number;
  kicks: number;
  mutes: number;
  deletedMessages: number;
}

export interface ModerationHistory {
  summary: ModerationSummary;
  items: ModerationEntry[];
  /** Hay más entradas que las `items` devueltas. */
  hasMore: boolean;
}

/** Sobre quién se busca: las sanciones que recibió un usuario (en cualquier servidor) o las de un servidor. */
export type ModerationSubject = { userId: string } | { serverId: string };

export type ModerationHistoryFn = (subject: ModerationSubject) => Promise<ModerationHistory>;

interface Row {
  id: string;
  server_id: string;
  action: string;
  actor_id: string;
  target_id: string | null;
  reason: string | null;
  created_at: Date | string;
}

/**
 * Historial de moderación de un expediente, de `server_audit_logs` (lo llena el AuditConsumer con los eventos de
 * Server-Roles y Chat). Para un usuario, por `target_id` (idx_audit_target); para un servidor, por `server_id`.
 */
export function pgModerationHistory(pool: Pool): ModerationHistoryFn {
  return async (subject) => {
    const [column, value] = 'userId' in subject ? ['target_id', subject.userId] : ['server_id', subject.serverId];
    const where = `${column} = $1 AND action = ANY($2::text[])`;
    const params = [value, [...MODERATION_ACTIONS]];

    const [summary, items] = await Promise.all([
      pool.query<{ action: string; count: string }>(
        `SELECT action, COUNT(*)::text AS count FROM server_audit_logs WHERE ${where} GROUP BY action`,
        params,
      ),
      pool.query<Row>(
        `SELECT id, server_id, action, actor_id, target_id, reason, created_at
           FROM server_audit_logs WHERE ${where}
          ORDER BY created_at DESC, id DESC LIMIT $3`,
        [...params, CASE_HISTORY_LIMIT + 1],
      ),
    ]);

    const counts = new Map(summary.rows.map((r) => [r.action, Number(r.count)]));
    const rows = items.rows;
    return {
      summary: {
        bans: counts.get('MEMBER_BAN_ADD') ?? 0,
        kicks: counts.get('MEMBER_KICK') ?? 0,
        mutes: counts.get('MEMBER_MUTE') ?? 0,
        deletedMessages: counts.get('MESSAGE_DELETE') ?? 0,
      },
      items: rows.slice(0, CASE_HISTORY_LIMIT).map((r) => ({
        id: r.id,
        serverId: r.server_id,
        action: r.action as ModerationAction,
        actorId: r.actor_id,
        targetId: r.target_id,
        reason: r.reason,
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      })),
      hasMore: rows.length > CASE_HISTORY_LIMIT,
    };
  };
}
