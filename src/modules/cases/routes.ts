import type { FastifyInstance } from 'fastify';
import { sendProblem } from '../../utils/problem';
import { requireStaffIdentity } from '../metrics/routes';
import { isValidServerId, resolveServerMetricsRange, type ServerActivityMetrics } from '../metrics/serverMetrics';
import type { ModerationHistory, ModerationHistoryFn, ModerationSubject } from './repository';
import type {
  CaseAccount,
  CaseLogger,
  CaseServer,
  CaseSources,
  CaseUserActivity,
  CaseUserServer,
} from './sources';

/** Período de la actividad por defecto (`?days=`, entre 1 y 366). */
export const CASE_DEFAULT_DAYS = 30;

const MAX_USER_ID_LENGTH = 255;

export interface CaseRoutesOptions {
  sources: CaseSources;
  moderationHistory: ModerationHistoryFn;
  now?: () => Date;
}

/**
 * Los reportes de usuarios ("Reportar mensaje o usuario") no existen en la plataforma: el expediente lo dice en vez
 * de mostrar una lista vacía, que se leería como "nadie lo reportó".
 */
const REPORTS_NOT_AVAILABLE = { available: false } as const;

export interface UserCaseFile {
  userId: string;
  generatedAt: string;
  /** Alguna parte no se pudo leer (va en null): el resto es válido. */
  partial: boolean;
  account: CaseAccount | null;
  servers: CaseUserServer[] | null;
  activity: CaseUserActivity | null;
  moderation: ModerationHistory | null;
  reports: typeof REPORTS_NOT_AVAILABLE;
}

export interface ServerCaseFile {
  serverId: string;
  generatedAt: string;
  partial: boolean;
  server: CaseServer;
  activity: ServerActivityMetrics | null;
  moderation: ModerationHistory | null;
  reports: typeof REPORTS_NOT_AVAILABLE;
}

/**
 * Expedientes de investigación del backoffice (historia optativa): todo lo que la plataforma sabe de un usuario o
 * de un servidor, en una sola respuesta para el staff. Kong exige staff en /api/v1/admin/* y acá se vuelve a
 * chequear. Solo lectura: las acciones (suspender, reactivar, eliminar) siguen en sus endpoints de siempre.
 */
export async function caseRoutes(app: FastifyInstance, options: CaseRoutesOptions): Promise<void> {
  const { sources, moderationHistory } = options;
  const now = options.now ?? (() => new Date());

  app.addHook('onRequest', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
  });

  async function history(subject: ModerationSubject, log: CaseLogger): Promise<ModerationHistory | null> {
    try {
      return await moderationHistory(subject);
    } catch (err) {
      log.warn({ err, source: 'audit-db' }, 'cases: no se pudo leer el historial de moderación');
      return null;
    }
  }

  app.get<{ Params: { userId: string }; Querystring: { days?: unknown } }>(
    '/api/v1/admin/cases/users/:userId',
    { preHandler: requireStaffIdentity },
    async (request, reply) => {
      const requested = request.params.userId.trim();
      if (requested.length === 0 || requested.length > MAX_USER_ID_LENGTH) {
        return sendProblem(request, reply, 400, 'La solicitud tiene campos inválidos', {
          errors: [{ field: 'userId', message: `Debe tener entre 1 y ${MAX_USER_ID_LENGTH} caracteres` }],
        });
      }
      const range = resolveServerMetricsRange({ days: request.query?.days ?? String(CASE_DEFAULT_DAYS) }, now());
      if (!range.ok) {
        return sendProblem(request, reply, 400, 'La solicitud tiene campos inválidos', { errors: range.errors });
      }

      // Primero la cuenta: resuelve un alias al id canónico, que es el que usan los demás servicios
      const account = await sources.userAccount(requested, request.log);
      if (account.status === 'not_found') {
        return sendProblem(request, reply, 404, 'User not found');
      }
      const userId = account.status === 'ok' ? account.data.userId : requested;

      const [servers, activity, moderation] = await Promise.all([
        sources.userServers(userId, request.log),
        sources.userActivity(userId, range.range, request.log),
        history({ userId }, request.log),
      ]);

      const file: UserCaseFile = {
        userId,
        generatedAt: now().toISOString(),
        partial: account.status !== 'ok' || servers.status !== 'ok' || activity.status !== 'ok' || moderation === null,
        account: account.status === 'ok' ? account.data : null,
        servers: servers.status === 'ok' ? servers.data : null,
        activity: activity.status === 'ok' ? activity.data : null,
        moderation,
        reports: REPORTS_NOT_AVAILABLE,
      };
      return file;
    },
  );

  app.get<{ Params: { serverId: string }; Querystring: { days?: unknown } }>(
    '/api/v1/admin/cases/servers/:serverId',
    { preHandler: requireStaffIdentity },
    async (request, reply) => {
      const { serverId } = request.params;
      if (!isValidServerId(serverId)) {
        return sendProblem(request, reply, 400, 'La solicitud tiene campos inválidos', {
          errors: [{ field: 'serverId', message: 'Debe ser un UUID' }],
        });
      }
      const range = resolveServerMetricsRange({ days: request.query?.days ?? String(CASE_DEFAULT_DAYS) }, now());
      if (!range.ok) {
        return sendProblem(request, reply, 400, 'La solicitud tiene campos inválidos', { errors: range.errors });
      }

      const summary = await sources.serverSummary(serverId, request.log);
      if (summary.status === 'not_found') {
        return sendProblem(request, reply, 404, 'Server not found');
      }
      if (summary.status === 'unavailable') {
        // Sin el servidor no hay expediente que mostrar (ni a quién suspender): que el staff reintente
        return sendProblem(request, reply, 503, 'No se pudo consultar el servidor. Probá de nuevo en un rato.');
      }

      const [activity, moderation] = await Promise.all([
        sources.serverActivity(serverId, range.range, request.log),
        history({ serverId }, request.log),
      ]);

      const file: ServerCaseFile = {
        serverId,
        generatedAt: now().toISOString(),
        partial: activity === null || activity.partial || moderation === null,
        server: summary.data,
        activity,
        moderation,
        reports: REPORTS_NOT_AVAILABLE,
      };
      return file;
    },
  );
}
