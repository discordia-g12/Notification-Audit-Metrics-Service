import type { MetricsRange } from '../metrics/range';
import { collectServerActivityMetrics, type ServerActivityMetrics } from '../metrics/serverMetrics';
import type { FetchFn } from '../metrics/sources';

/**
 * Lo que el expediente lee de los otros servicios, por sus endpoints /internal (no pasan por Kong). Cada consulta
 * tiene su timeout y no corta a las demás: si una falla, esa parte va en null y el expediente sale `partial`.
 */
export interface CaseSourcesConfig {
  authServiceUrl: string;
  coreServiceUrl: string;
  chatEngineUrl: string;
  timeoutMs: number;
  fetchFn?: FetchFn;
}

export interface CaseLogger {
  warn: (fields: Record<string, unknown>, message: string) => void;
}

/** ok con los datos, not_found (404 del servicio) o unavailable (timeout, red, 5xx o una respuesta que no se entiende). */
export type SourceResult<T> = { status: 'ok'; data: T } | { status: 'not_found' } | { status: 'unavailable' };

export interface CaseAccount {
  userId: string;
  username: string;
  displayName: string | null;
  email: string | null;
  createdAt: string | null;
  isSuspended: boolean;
  suspendedAt: string | null;
  suspendedBy: string | null;
  suspensionReason: string | null;
}

export interface CaseUserServer {
  id: string;
  name: string;
  iconUrl: string | null;
  isOwner: boolean;
  joinedAt: string | null;
  memberCount: number;
  isSuspended: boolean;
}

export interface CaseUserActivity {
  from: string;
  to: string;
  messages: number;
  deletedMessages: number;
  channels: number;
  directMessages: number;
  lastMessageAt: string | null;
}

export interface CaseServer {
  id: string;
  name: string;
  description: string | null;
  ownerId: string;
  iconUrl: string | null;
  memberCount: number;
  boostLevel: number;
  createdAt: string | null;
  isSuspended: boolean;
  suspendedAt: string | null;
  suspendedBy: string | null;
  suspensionReason: string | null;
}

type Json = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const bool = (v: unknown): boolean => v === true;

/** Server-Roles y Auth guardan las fechas en UTC sin zona: se les agrega la Z para que el front no las tome como locales. */
function utcIso(v: unknown): string | null {
  if (typeof v !== 'string' || v.length === 0) return null;
  return /(Z|[+-]\d\d:?\d\d)$/.test(v) ? v : `${v}Z`;
}

class UnexpectedPayload extends Error {}

function reasonOf(err: unknown): string {
  if (err instanceof UnexpectedPayload) return 'unexpected_payload';
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) return 'timeout';
  return 'network';
}

export class CaseSources {
  private readonly fetchFn: FetchFn;

  constructor(private readonly config: CaseSourcesConfig) {
    this.fetchFn = config.fetchFn ?? fetch;
  }

  private async get<T>(
    source: string,
    url: string,
    parse: (body: Json) => T,
    logger: CaseLogger,
  ): Promise<SourceResult<T>> {
    try {
      const res = await this.fetchFn(url, { signal: AbortSignal.timeout(this.config.timeoutMs) });
      if (res.status === 404) return { status: 'not_found' };
      if (!res.ok) {
        logger.warn({ source, reason: `http_${res.status}` }, 'cases: no se pudo consultar una fuente');
        return { status: 'unavailable' };
      }
      const body = (await res.json()) as unknown;
      if (!body || typeof body !== 'object') throw new UnexpectedPayload();
      return { status: 'ok', data: parse(body as Json) };
    } catch (err) {
      logger.warn({ source, reason: reasonOf(err) }, 'cases: no se pudo consultar una fuente');
      return { status: 'unavailable' };
    }
  }

  /** Auth-User: la cuenta (resuelve alias al id canónico). 404 si no existe. */
  userAccount(userId: string, logger: CaseLogger): Promise<SourceResult<CaseAccount>> {
    return this.get(
      'auth',
      `${this.config.authServiceUrl}/internal/users/${encodeURIComponent(userId)}/account`,
      (b) => {
        const id = str(b.user_id);
        const username = str(b.username);
        if (!id || !username) throw new UnexpectedPayload();
        return {
          userId: id,
          username,
          displayName: str(b.display_name),
          email: str(b.email),
          createdAt: utcIso(b.created_at),
          isSuspended: bool(b.is_suspended),
          suspendedAt: utcIso(b.suspended_at),
          suspendedBy: str(b.suspended_by),
          suspensionReason: str(b.suspension_reason),
        };
      },
      logger,
    );
  }

  /** Server-Roles: los servidores donde es miembro. */
  userServers(userId: string, logger: CaseLogger): Promise<SourceResult<CaseUserServer[]>> {
    return this.get(
      'server-roles',
      `${this.config.coreServiceUrl}/internal/users/${encodeURIComponent(userId)}/servers`,
      (b) => {
        if (!Array.isArray(b.servers)) throw new UnexpectedPayload();
        return (b.servers as Json[]).map((s) => ({
          id: String(s.id),
          name: str(s.name) ?? '',
          iconUrl: str(s.icon_url),
          isOwner: bool(s.is_owner),
          joinedAt: utcIso(s.joined_at),
          memberCount: num(s.member_count),
          isSuspended: bool(s.is_suspended),
        }));
      },
      logger,
    );
  }

  /** Chat: cuánto escribió en el período y su último mensaje. */
  userActivity(userId: string, range: MetricsRange, logger: CaseLogger): Promise<SourceResult<CaseUserActivity>> {
    const from = range.from.toISOString();
    const to = range.to.toISOString();
    const params = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    return this.get(
      'chat',
      `${this.config.chatEngineUrl}/internal/metrics/users/${encodeURIComponent(userId)}?${params}`,
      (b) => {
        if (typeof b.messages !== 'number') throw new UnexpectedPayload();
        return {
          from,
          to,
          messages: num(b.messages),
          deletedMessages: num(b.deletedMessages),
          channels: num(b.channels),
          directMessages: num(b.directMessages),
          lastMessageAt: str(b.lastMessageAt),
        };
      },
      logger,
    );
  }

  /** Server-Roles: el servidor como lo ve el backoffice. 404 si no existe. */
  serverSummary(serverId: string, logger: CaseLogger): Promise<SourceResult<CaseServer>> {
    return this.get(
      'server-roles',
      `${this.config.coreServiceUrl}/internal/servers/${encodeURIComponent(serverId)}/summary`,
      (b) => {
        const ownerId = str(b.owner_id);
        if (!ownerId) throw new UnexpectedPayload();
        return {
          id: String(b.id),
          name: str(b.name) ?? '',
          description: str(b.description),
          ownerId,
          iconUrl: str(b.icon_url),
          memberCount: num(b.member_count),
          boostLevel: num(b.boost_level),
          createdAt: utcIso(b.created_at),
          isSuspended: bool(b.is_suspended),
          suspendedAt: utcIso(b.suspended_at),
          suspendedBy: str(b.suspended_by),
          suspensionReason: str(b.suspension_reason),
        };
      },
      logger,
    );
  }

  /**
   * Server-Roles y Chat: la actividad del servidor en el período, la misma de las métricas del servidor (mensajes,
   * miembros activos, nuevos miembros). null si Server-Roles no responde; `partial` si falló solo Chat.
   */
  async serverActivity(serverId: string, range: MetricsRange, logger: CaseLogger): Promise<ServerActivityMetrics | null> {
    const result = await collectServerActivityMetrics(
      serverId,
      range,
      {
        chatEngineUrl: this.config.chatEngineUrl,
        coreServiceUrl: this.config.coreServiceUrl,
        timeoutMs: this.config.timeoutMs,
        fetchFn: this.config.fetchFn,
      },
      logger,
    );
    if (result.notFound) return null;
    const { metrics } = result;
    // Sin Server-Roles no hay ningún dato: el collector devuelve todo en null
    return metrics.newMembers === null && metrics.messagesSent === null ? null : metrics;
  }
}
