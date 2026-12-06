import type { FetchFn } from '../metrics/sources';

/**
 * Lo que el reporte consulta a Server-Roles y a Chat por sus /internal (no pasan por Kong): si el que reporta es
 * miembro y si ve el canal del mensaje, el mensaje en sí y quiénes moderan el servidor.
 */
export interface ReportSourcesConfig {
  serverRolesUrl: string;
  chatEngineUrl: string;
  timeoutMs: number;
  fetchFn?: FetchFn;
}

/** 404 del servicio, 403 (no es miembro, no ve el canal o el servidor está suspendido) o sin respuesta. */
export type Lookup<T> =
  | { status: 'ok'; data: T }
  | { status: 'not_found' }
  | { status: 'forbidden' }
  | { status: 'unavailable' };

export interface MemberPermissions {
  isOwner: boolean;
  canModerate: boolean;
}

export interface ChatMessage {
  id: string;
  channelId: string;
  threadId: string | null;
  authorId: string;
  content: string;
  attachmentCount: number;
  isDeleted: boolean;
  isSystem: boolean;
  createdAt: Date | null;
}

type Json = Record<string, unknown>;

export class ReportSources {
  private readonly fetchFn: FetchFn;
  private readonly serverRolesUrl: string;
  private readonly chatEngineUrl: string;

  constructor(private readonly config: ReportSourcesConfig) {
    this.fetchFn = config.fetchFn ?? fetch;
    this.serverRolesUrl = config.serverRolesUrl.replace(/\/+$/, '');
    this.chatEngineUrl = config.chatEngineUrl.replace(/\/+$/, '');
  }

  private async get<T>(url: string, parse: (body: Json) => T): Promise<Lookup<T>> {
    try {
      const res = await this.fetchFn(url, { signal: AbortSignal.timeout(this.config.timeoutMs) });
      if (res.status === 404) return { status: 'not_found' };
      if (res.status === 403) return { status: 'forbidden' };
      if (!res.ok) return { status: 'unavailable' };
      const body = (await res.json()) as unknown;
      if (!body || typeof body !== 'object') return { status: 'unavailable' };
      return { status: 'ok', data: parse(body as Json) };
    } catch {
      return { status: 'unavailable' };
    }
  }

  /** Server-Roles: si es miembro (forbidden si no) y si modera. not_found si el servidor no existe. */
  permissions(serverId: string, userId: string): Promise<Lookup<MemberPermissions>> {
    return this.get(
      `${this.serverRolesUrl}/internal/servers/${encodeURIComponent(serverId)}/members/${encodeURIComponent(userId)}/permissions`,
      (b) => ({ isOwner: b.is_owner === true, canModerate: b.can_moderate === true || b.is_owner === true }),
    );
  }

  /** Server-Roles: de qué servidor es el canal, si el usuario lo ve (forbidden si no). */
  channelServer(channelId: string, userId: string): Promise<Lookup<string>> {
    return this.get(
      `${this.serverRolesUrl}/internal/channels/${encodeURIComponent(channelId)}/access?user_id=${encodeURIComponent(userId)}`,
      (b) => String(b.server_id ?? ''),
    );
  }

  /** Server-Roles: el dueño y los miembros con permisos de moderación. */
  moderatorIds(serverId: string): Promise<Lookup<string[]>> {
    return this.get(`${this.serverRolesUrl}/internal/servers/${encodeURIComponent(serverId)}/moderator-ids`, (b) =>
      Array.isArray(b.user_ids) ? b.user_ids.filter((id): id is string => typeof id === 'string') : [],
    );
  }

  /** Chat: el mensaje reportado. */
  message(messageId: string): Promise<Lookup<ChatMessage>> {
    return this.get(`${this.chatEngineUrl}/internal/messages/${encodeURIComponent(messageId)}`, (b) => ({
      id: String(b.id),
      channelId: String(b.channelId ?? ''),
      threadId: typeof b.threadId === 'string' ? b.threadId : null,
      authorId: String(b.authorId ?? ''),
      content: typeof b.content === 'string' ? b.content : '',
      attachmentCount: typeof b.attachmentCount === 'number' ? b.attachmentCount : 0,
      isDeleted: b.isDeleted === true,
      isSystem: b.isSystem === true,
      createdAt: typeof b.createdAt === 'string' ? new Date(b.createdAt) : null,
    }));
  }
}
