import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sendProblem } from '../../utils/problem';
import { DuplicateReportError, type ReportStore } from './repository';
import type { ReportSources } from './sources';
import {
  REPORT_CONTENT_MAX,
  REPORT_REASON_MAX,
  REPORT_STATUSES,
  type Report,
  type ReportStatus,
  type ReportedMessage,
} from './types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ID_LENGTH = 255;
const DEFAULT_PAGE = 50;
/** Hasta 10 reportes por persona y servidor cada 10 minutos: alcanza de sobra y frena que se inunde a los moderadores de avisos. */
export const REPORTS_PER_WINDOW = 10;
export const REPORT_WINDOW_MS = 10 * 60 * 1000;
const MAX_PAGE = 100;

export interface ReportRoutesOptions {
  store: ReportStore;
  sources: ReportSources;
  /** Avisa a los moderadores por la bandeja, el inbox y el push. Si falla, el reporte queda igual en la cola. */
  notifyModerators: (report: Report) => Promise<void>;
}

/** Lo que ve quien reportó: no le hace falta la copia del mensaje ni la revisión. */
const toReporterView = (r: Report) => ({
  id: r.id,
  serverId: r.serverId,
  targetType: r.targetType,
  targetUserId: r.targetUserId,
  messageId: r.message?.id ?? null,
  reason: r.reason,
  status: r.status,
  createdAt: r.createdAt,
});

/** Lo que ven los moderadores (y el staff en el expediente). */
export const toReportView = (r: Report) => ({
  id: r.id,
  serverId: r.serverId,
  reporterId: r.reporterId,
  targetType: r.targetType,
  targetUserId: r.targetUserId,
  message: r.message,
  reason: r.reason,
  status: r.status,
  reviewedBy: r.reviewedBy,
  reviewedAt: r.reviewedAt,
  reviewNote: r.reviewNote,
  createdAt: r.createdAt,
});

function userIdOf(request: FastifyRequest): string | null {
  const id = request.headers['x-user-id'];
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH ? id : null;
}

const isId = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= MAX_ID_LENGTH;

function invalid(request: FastifyRequest, reply: FastifyReply, field: string, message: string) {
  return sendProblem(request, reply, 400, 'La solicitud tiene campos inválidos', { errors: [{ field, message }] });
}

const UNAVAILABLE = 'No pudimos verificar el reporte. Probá de nuevo en un rato.';

/**
 * "Reportar mensaje o usuario" (historia #62, ADR-010). Cualquier miembro reporta un mensaje que ve o a otro
 * miembro, con un motivo; los moderadores del servidor (el dueño y quienes tienen permisos de moderación) reciben el
 * aviso y lo revisan en la cola. Kong valida el token y pone X-User-Id; la membresía y los permisos los dice
 * Server-Roles en cada pedido.
 */
export async function reportRoutes(app: FastifyInstance, options: ReportRoutesOptions): Promise<void> {
  const { store, sources, notifyModerators } = options;

  app.addHook('onRequest', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
  });

  app.post<{ Params: { serverId: string }; Body: Record<string, unknown> | null }>(
    '/api/v1/servers/:serverId/reports',
    async (request, reply) => {
      const reporterId = userIdOf(request);
      if (!reporterId) return sendProblem(request, reply, 401, 'Unauthorized: missing user identity');
      const { serverId } = request.params;
      if (!UUID_RE.test(serverId)) return invalid(request, reply, 'serverId', 'Debe ser un UUID');

      const body = request.body && typeof request.body === 'object' ? request.body : {};
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (reason.length === 0 || reason.length > REPORT_REASON_MAX) {
        return invalid(request, reply, 'reason', `Contá el motivo (hasta ${REPORT_REASON_MAX} caracteres)`);
      }
      const targetType = body.targetType;
      if (targetType !== 'message' && targetType !== 'user') {
        return invalid(request, reply, 'targetType', "Tiene que ser 'message' o 'user'");
      }
      if (targetType === 'message' && !isId(body.messageId)) return invalid(request, reply, 'messageId', 'Falta el mensaje');
      if (targetType === 'user' && !isId(body.userId)) return invalid(request, reply, 'userId', 'Falta el usuario');

      const membership = await sources.permissions(serverId, reporterId);
      if (membership.status === 'not_found') return sendProblem(request, reply, 404, 'Server not found');
      if (membership.status === 'forbidden') {
        return sendProblem(request, reply, 403, 'Solo los miembros del servidor pueden reportar.');
      }
      if (membership.status === 'unavailable') return sendProblem(request, reply, 503, UNAVAILABLE);

      let targetUserId: string;
      let message: ReportedMessage | null = null;
      if (targetType === 'message') {
        const messageId = (body.messageId as string).trim();
        const found = await sources.message(messageId);
        if (found.status === 'unavailable') return sendProblem(request, reply, 503, UNAVAILABLE);
        // Un mensaje que no ve (otro servidor, un DM, un canal privado) se responde igual que uno que no existe
        if (found.status !== 'ok' || found.data.isDeleted || found.data.isSystem) {
          return sendProblem(request, reply, 404, 'Ese mensaje no existe o ya fue borrado.');
        }
        const channel = await sources.channelServer(found.data.channelId, reporterId);
        if (channel.status === 'unavailable') return sendProblem(request, reply, 503, UNAVAILABLE);
        if (channel.status !== 'ok' || channel.data !== serverId) {
          return sendProblem(request, reply, 404, 'Ese mensaje no existe o ya fue borrado.');
        }
        if (found.data.authorId === reporterId) {
          return invalid(request, reply, 'messageId', 'No podés reportar tu propio mensaje');
        }
        targetUserId = found.data.authorId;
        message = {
          id: found.data.id,
          channelId: found.data.channelId,
          threadId: found.data.threadId,
          content: found.data.content.slice(0, REPORT_CONTENT_MAX),
          attachmentCount: found.data.attachmentCount,
          createdAt: found.data.createdAt,
        };
      } else {
        targetUserId = (body.userId as string).trim();
        if (targetUserId === reporterId) return invalid(request, reply, 'userId', 'No podés reportarte a vos');
        const target = await sources.permissions(serverId, targetUserId);
        if (target.status === 'unavailable') return sendProblem(request, reply, 503, UNAVAILABLE);
        if (target.status !== 'ok') return sendProblem(request, reply, 404, 'Ese usuario no es miembro del servidor.');
      }

      // CA 2: ya tiene uno pendiente sobre lo mismo
      const duplicateDetail =
        targetType === 'message'
          ? 'Ya tenés un reporte pendiente sobre este mensaje.'
          : 'Ya tenés un reporte pendiente sobre este usuario.';
      const targetKey = message?.id ?? targetUserId;
      if (await store.findPending(serverId, reporterId, targetType, targetKey)) {
        return sendProblem(request, reply, 409, duplicateDetail);
      }

      if ((await store.countRecent(serverId, reporterId, new Date(Date.now() - REPORT_WINDOW_MS))) >= REPORTS_PER_WINDOW) {
        reply.header('retry-after', String(REPORT_WINDOW_MS / 1000));
        return sendProblem(request, reply, 429, 'Hiciste muchos reportes seguidos. Probá de nuevo en unos minutos.');
      }

      let report: Report;
      try {
        report = await store.create({ serverId, reporterId, targetType, targetUserId, message, reason });
      } catch (err) {
        // Dos envíos a la vez: el índice único deja pasar uno solo
        if (err instanceof DuplicateReportError) return sendProblem(request, reply, 409, duplicateDetail);
        throw err;
      }

      // CA 1: los moderadores lo reciben. Si el aviso falla, el reporte ya está en su cola
      try {
        await notifyModerators(report);
      } catch (err) {
        request.log.warn({ err, reportId: report.id }, 'reports: no se pudo avisar a los moderadores');
      }
      return reply.code(201).send(toReporterView(report));
    },
  );

  /** Moderadores: si no puede moderar, 403; si el servidor no existe, 404. Devuelve false si ya respondió. */
  async function requireModerator(request: FastifyRequest, reply: FastifyReply, serverId: string, userId: string) {
    const access = await sources.permissions(serverId, userId);
    if (access.status === 'not_found') {
      await sendProblem(request, reply, 404, 'Server not found');
      return false;
    }
    if (access.status === 'unavailable') {
      await sendProblem(request, reply, 503, 'No pudimos verificar tus permisos. Probá de nuevo en un rato.');
      return false;
    }
    if (access.status === 'forbidden' || !access.data.canModerate) {
      await sendProblem(request, reply, 403, 'Forbidden: User does not have moderation permissions');
      return false;
    }
    return true;
  }

  app.get<{ Params: { serverId: string }; Querystring: { status?: string; limit?: string; before?: string } }>(
    '/api/v1/servers/:serverId/reports',
    async (request, reply) => {
      const userId = userIdOf(request);
      if (!userId) return sendProblem(request, reply, 401, 'Unauthorized: missing user identity');
      const { serverId } = request.params;
      if (!UUID_RE.test(serverId)) return invalid(request, reply, 'serverId', 'Debe ser un UUID');

      const rawStatus = request.query?.status ?? 'pending';
      if (rawStatus !== 'all' && !REPORT_STATUSES.includes(rawStatus as ReportStatus)) {
        return invalid(request, reply, 'status', 'Tiene que ser pending, resolved, dismissed o all');
      }
      const limit = request.query?.limit === undefined ? DEFAULT_PAGE : Number(request.query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
        return invalid(request, reply, 'limit', `Tiene que ser un entero entre 1 y ${MAX_PAGE}`);
      }
      if (!(await requireModerator(request, reply, serverId, userId))) return reply;

      const page = await store.list(serverId, {
        status: rawStatus === 'all' ? null : (rawStatus as ReportStatus),
        limit,
        before: request.query?.before,
        // Un moderador reportado no ve los reportes sobre él (ni quién lo reportó)
        viewerId: userId,
      });
      return { ...page, items: page.items.map(toReportView) };
    },
  );

  app.patch<{ Params: { serverId: string; reportId: string }; Body: Record<string, unknown> | null }>(
    '/api/v1/servers/:serverId/reports/:reportId',
    async (request, reply) => {
      const userId = userIdOf(request);
      if (!userId) return sendProblem(request, reply, 401, 'Unauthorized: missing user identity');
      const { serverId, reportId } = request.params;
      if (!UUID_RE.test(serverId)) return invalid(request, reply, 'serverId', 'Debe ser un UUID');

      const body = request.body && typeof request.body === 'object' ? request.body : {};
      if (body.status !== 'resolved' && body.status !== 'dismissed') {
        return invalid(request, reply, 'status', "Tiene que ser 'resolved' o 'dismissed'");
      }
      const note = typeof body.note === 'string' ? body.note.trim() : '';
      if (note.length > REPORT_REASON_MAX) {
        return invalid(request, reply, 'note', `Hasta ${REPORT_REASON_MAX} caracteres`);
      }
      if (!(await requireModerator(request, reply, serverId, userId))) return reply;

      const result = await store.review(serverId, reportId, {
        status: body.status,
        reviewerId: userId,
        note: note || null,
      });
      // También 404 si el reporte es sobre quien revisa: no lo puede ver ni descartar
      if (!result) return sendProblem(request, reply, 404, 'Report not found');
      if (!result.changed) return sendProblem(request, reply, 409, 'Ese reporte ya fue revisado.');
      return toReportView(result.report);
    },
  );
}
