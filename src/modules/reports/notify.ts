import type { Pool } from 'pg';
import { insertNotifications } from '../notifications/repository';
import type { Notification } from '../notifications/types';
import type { ReportSources } from './sources';
import type { Report } from './types';

/** Largo del preview de la bandeja (el mismo tope que la columna). */
const PREVIEW_MAX = 140;

/**
 * Avisa de un reporte nuevo a los moderadores del servidor (CA 1), menos a quien reportó y al reportado: un aviso con motivo
 * `report` en la bandeja de cada uno y, después, el inbox de Chat y el push (`deliver`). El preview es el motivo.
 */
export function reportNotifier(deps: {
  pool: Pool;
  sources: ReportSources;
  deliver: (created: Notification[]) => void;
}): (report: Report) => Promise<void> {
  return async (report) => {
    const moderators = await deps.sources.moderatorIds(report.serverId);
    if (moderators.status !== 'ok') throw new Error(`moderator-ids: ${moderators.status}`);
    // Ni quien reportó ni el reportado (si modera): no se entera de quién lo reportó ni revisa su propio reporte
    const recipients = moderators.data.filter((id) => id !== report.reporterId && id !== report.targetUserId);
    const created = await insertNotifications(
      deps.pool,
      recipients.map((userId) => ({
        userId,
        reason: 'report' as const,
        serverId: report.serverId,
        channelId: report.message?.channelId ?? '',
        threadId: report.message?.threadId ?? null,
        // El id del reporte: abrir el aviso lleva a la cola de reportes del servidor
        messageId: report.id,
        actorId: report.reporterId,
        preview: report.reason.slice(0, PREVIEW_MAX),
        eventId: `report:${report.id}`,
        createdAt: report.createdAt,
      })),
    );
    if (created.length > 0) deps.deliver(created);
  };
}
