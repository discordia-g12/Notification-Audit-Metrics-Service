import type { Pool } from 'pg';
import type { NewReport, Report, ReportStatus, ReportTargetType } from './types';

interface ReportRow {
  id: string;
  server_id: string;
  reporter_id: string;
  target_type: ReportTargetType;
  target_user_id: string;
  message_id: string | null;
  channel_id: string | null;
  thread_id: string | null;
  message_content: string;
  message_attachment_count: number;
  message_created_at: Date | null;
  reason: string;
  status: ReportStatus;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  review_note: string | null;
  created_at: Date;
}

const COLUMNS = `id, server_id, reporter_id, target_type, target_user_id, message_id, channel_id, thread_id,
  message_content, message_attachment_count, message_created_at, reason, status, reviewed_by, reviewed_at,
  review_note, created_at`;

/** Código de Postgres para una fila que viola un índice único. */
const UNIQUE_VIOLATION = '23505';

export class DuplicateReportError extends Error {
  constructor() {
    super('Ya hay un reporte pendiente de esta persona sobre ese contenido');
  }
}

function toReport(row: ReportRow): Report {
  return {
    id: row.id,
    serverId: row.server_id,
    reporterId: row.reporter_id,
    targetType: row.target_type,
    targetUserId: row.target_user_id,
    message: row.message_id
      ? {
          id: row.message_id,
          channelId: row.channel_id ?? '',
          threadId: row.thread_id,
          content: row.message_content,
          attachmentCount: row.message_attachment_count,
          createdAt: row.message_created_at,
        }
      : null,
    reason: row.reason,
    status: row.status,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    reviewNote: row.review_note,
    createdAt: row.created_at,
  };
}

export interface ReportStore {
  /** DuplicateReportError si ya tiene uno pendiente sobre lo mismo (CA 2). */
  create(report: NewReport): Promise<Report>;
  findPending(serverId: string, reporterId: string, targetType: ReportTargetType, targetKey: string): Promise<Report | null>;
  /** `viewerId`: los reportes sobre quien mira no se le muestran (ni cuentan como pendientes). */
  list(serverId: string, options: ListOptions): Promise<ReportPage>;
  /** Cuántos reportes hizo alguien en el servidor desde `since` (límite contra el abuso de avisos). */
  countRecent(serverId: string, reporterId: string, since: Date): Promise<number>;
  /**
   * null si no existe en ese servidor o si es sobre quien revisa (nadie revisa sus propios reportes); el reporte tal
   * como quedó si ya estaba revisado (sin cambiarlo).
   */
  review(
    serverId: string,
    id: string,
    change: { status: Exclude<ReportStatus, 'pending'>; reviewerId: string; note: string | null },
  ): Promise<{ report: Report; changed: boolean } | null>;
}

export interface ListOptions {
  status: ReportStatus | null;
  limit: number;
  before?: string;
  viewerId?: string;
}

export interface ReportPage {
  items: Report[];
  /** Pendientes del servidor (para el contador de la cola), sin importar el filtro. */
  pendingCount: number;
  nextCursor: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PgReportStore implements ReportStore {
  constructor(private readonly pool: Pool) {}

  async create(report: NewReport): Promise<Report> {
    const m = report.message;
    try {
      const { rows } = await this.pool.query<ReportRow>(
        `INSERT INTO reports (server_id, reporter_id, target_type, target_user_id, message_id, channel_id, thread_id,
                              message_content, message_attachment_count, message_created_at, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING ${COLUMNS}`,
        [
          report.serverId,
          report.reporterId,
          report.targetType,
          report.targetUserId,
          m?.id ?? null,
          m?.channelId ?? null,
          m?.threadId ?? null,
          m?.content ?? '',
          m?.attachmentCount ?? 0,
          m?.createdAt ?? null,
          report.reason,
        ],
      );
      return toReport(rows[0]);
    } catch (err) {
      if ((err as { code?: string }).code === UNIQUE_VIOLATION) throw new DuplicateReportError();
      throw err;
    }
  }

  async findPending(serverId: string, reporterId: string, targetType: ReportTargetType, targetKey: string) {
    const { rows } = await this.pool.query<ReportRow>(
      `SELECT ${COLUMNS} FROM reports
        WHERE server_id = $1 AND reporter_id = $2 AND target_type = $3
          AND COALESCE(message_id, target_user_id) = $4 AND status = 'pending'
        LIMIT 1`,
      [serverId, reporterId, targetType, targetKey],
    );
    return rows[0] ? toReport(rows[0]) : null;
  }

  async countRecent(serverId: string, reporterId: string, since: Date) {
    const { rows } = await this.pool.query<{ count: string }>(
      `SELECT count(*) FROM reports WHERE server_id = $1 AND reporter_id = $2 AND created_at > $3`,
      [serverId, reporterId, since],
    );
    return Number(rows[0].count);
  }

  async list(serverId: string, options: ListOptions) {
    const params: unknown[] = [serverId, options.limit + 1];
    const filters = ['server_id = $1'];
    const pendingParams: unknown[] = [serverId];
    let pendingFilter = '';
    if (options.viewerId) {
      params.push(options.viewerId);
      filters.push(`target_user_id <> $${params.length}`);
      pendingParams.push(options.viewerId);
      pendingFilter = ' AND target_user_id <> $2';
    }
    if (options.status) {
      params.push(options.status);
      filters.push(`status = $${params.length}`);
    }
    if (options.before && UUID_RE.test(options.before)) {
      params.push(options.before);
      filters.push(
        `(created_at, id) < (SELECT created_at, id FROM reports WHERE id = $${params.length} AND server_id = $1)`,
      );
    }
    const [page, pending] = await Promise.all([
      this.pool.query<ReportRow>(
        `SELECT ${COLUMNS} FROM reports WHERE ${filters.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $2`,
        params,
      ),
      this.pool.query<{ count: string }>(
        `SELECT count(*) FROM reports WHERE server_id = $1 AND status = 'pending'${pendingFilter}`,
        pendingParams,
      ),
    ]);
    const items = page.rows.slice(0, options.limit).map(toReport);
    return {
      items,
      pendingCount: Number(pending.rows[0].count),
      nextCursor: page.rows.length > options.limit ? items[items.length - 1].id : null,
    };
  }

  async review(
    serverId: string,
    id: string,
    change: { status: Exclude<ReportStatus, 'pending'>; reviewerId: string; note: string | null },
  ) {
    if (!UUID_RE.test(id)) return null;
    const updated = await this.pool.query<ReportRow>(
      `UPDATE reports SET status = $3, reviewed_by = $4, reviewed_at = now(), review_note = $5
        WHERE id = $1 AND server_id = $2 AND status = 'pending' AND target_user_id <> $4
        RETURNING ${COLUMNS}`,
      [id, serverId, change.status, change.reviewerId, change.note],
    );
    if (updated.rows[0]) return { report: toReport(updated.rows[0]), changed: true };
    const current = await this.pool.query<ReportRow>(
      `SELECT ${COLUMNS} FROM reports WHERE id = $1 AND server_id = $2 AND target_user_id <> $3`,
      [id, serverId, change.reviewerId],
    );
    return current.rows[0] ? { report: toReport(current.rows[0]), changed: false } : null;
  }
}

/** Los reportes de un expediente: los que recibió un usuario (en cualquier servidor) o los de un servidor. */
export interface CaseReports {
  summary: { total: number; pending: number };
  items: Report[];
  hasMore: boolean;
}

export const CASE_REPORTS_LIMIT = 50;

export async function caseReports(pool: Pool, subject: { userId: string } | { serverId: string }): Promise<CaseReports> {
  const [column, value] = 'userId' in subject ? ['target_user_id', subject.userId] : ['server_id', subject.serverId];
  const [summary, items] = await Promise.all([
    pool.query<{ total: string; pending: string }>(
      `SELECT count(*) AS total, count(*) FILTER (WHERE status = 'pending') AS pending FROM reports WHERE ${column} = $1`,
      [value],
    ),
    pool.query<ReportRow>(
      `SELECT ${COLUMNS} FROM reports WHERE ${column} = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
      [value, CASE_REPORTS_LIMIT + 1],
    ),
  ]);
  return {
    summary: { total: Number(summary.rows[0].total), pending: Number(summary.rows[0].pending) },
    items: items.rows.slice(0, CASE_REPORTS_LIMIT).map(toReport),
    hasMore: items.rows.length > CASE_REPORTS_LIMIT,
  };
}
