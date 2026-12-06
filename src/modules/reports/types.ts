export const REPORT_TARGET_TYPES = ['message', 'user'] as const;
export type ReportTargetType = (typeof REPORT_TARGET_TYPES)[number];

export const REPORT_STATUSES = ['pending', 'resolved', 'dismissed'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** Largo máximo del motivo y de la nota de revisión. */
export const REPORT_REASON_MAX = 500;
/** Lo que se guarda del texto del mensaje reportado. */
export const REPORT_CONTENT_MAX = 4000;

/** Copia del mensaje reportado, tomada al reportarlo. */
export interface ReportedMessage {
  id: string;
  channelId: string;
  /** Mensaje raíz si es una respuesta de hilo. */
  threadId: string | null;
  content: string;
  attachmentCount: number;
  createdAt: Date | null;
}

export interface NewReport {
  serverId: string;
  reporterId: string;
  targetType: ReportTargetType;
  targetUserId: string;
  message: ReportedMessage | null;
  reason: string;
}

export interface Report extends NewReport {
  id: string;
  status: ReportStatus;
  reviewedBy: string | null;
  reviewedAt: Date | null;
  reviewNote: string | null;
  createdAt: Date;
}
