# Notification-Audit-Metrics-Service

Notificaciones (bandeja, preferencias y push), auditoría, métricas y estado de la plataforma de Discordia.
Cómo encaja con el resto: [arquitectura del sistema](https://github.com/discordia-g12/discordia-orchestrator/blob/develop/docs/ARQUITECTURA.md).

## Stack

- **Lenguaje:** TypeScript sobre Node 26.
- **Framework:** Fastify 5.
- **Base de datos:** PostgreSQL (`pg` sin ORM, migraciones propias).
- **Mensajería:** RabbitMQ (`amqplib`), solo como consumidor.
- **Push:** Expo Push API (mobile) y Web Push con VAPID (`web-push`).

```text
src/
├── server.ts, app.ts   arranque, health checks y registro de los módulos
├── config/             lectura y validación de las variables de estado y métricas
├── db/                 migraciones y su runner
├── modules/            status, incidents, audit, metrics, notifications
└── utils/              chequeo de la base y respuestas problem+json
tests/
docs/                   ADRs y openapi.yaml
```

## Requisitos

- Node 26 (`.nvmrc`) y npm.
- Docker, para PostgreSQL.
- Opcionales: el servicio arranca sin RabbitMQ (reintenta), sin Server-Roles y sin Chat. Sin ellos no entran
  eventos, las rutas que verifican permisos de un servidor responden `503` y las métricas salen parciales.

## Correr en local

Todo en contenedores (servicio en `localhost:3001`, PostgreSQL en `localhost:5434`):

```bash
docker compose up -d --build
curl localhost:3001/readyz        # {"status":"ready"}
```

Desde el host, con recarga (servicio en `localhost:3000`). No lee `.env`: las variables van exportadas.

```bash
npm install
docker compose up -d notification_db
DATABASE_URL=postgresql://postgres:password@localhost:5434/notification_db npm run dev
```

Las migraciones se aplican solas al arrancar. `docker compose down` baja todo.

Para levantarlo con Kong y los demás servicios, usar
[`discordia-orchestrator`](https://github.com/discordia-g12/discordia-orchestrator) (`deploy/docker-compose.yml`,
servicio `notification-service`).

Sin Kong, la identidad se simula con headers (a través de Kong los pone el Gateway desde el token):

```bash
curl localhost:3000/api/v1/status
curl -H 'X-User-Role: staff' localhost:3000/api/v1/admin/status
curl -H 'X-User-Id: auth0|local' localhost:3000/api/v1/notifications
```

## Configuración

| Variable | Default | Descripción |
|---|---|---|
| `PORT` | `3000` | Puerto HTTP |
| `DATABASE_URL` | `postgresql://postgres:password@127.0.0.1:5432/notification_db` | PostgreSQL. En producción lleva `?sslmode=no-verify` (el RDS exige TLS y Node no trae la CA de Amazon) |
| `RABBITMQ_URL` | `amqp://admin:admin@rabbitmq:5672/` | Broker |
| `RABBITMQ_EXCHANGE` | `server.events` | Exchange `topic` del que se consume |
| `RABBITMQ_QUEUE` | `notification_audit_events.v2` | Cola de auditoría. No usar `notification_audit_events` (la vieja, sin DLQ) |
| `RABBITMQ_MESSAGE_QUEUE` | `notification_message_events` | Cola de notificaciones |
| `SERVER_ROLES_URL` | `http://server-roles-service:8080` | Server-Roles: permisos, miembros y visibilidad de canales. Si está definida, también la usan las métricas de un servidor |
| `CORE_SERVICE_URL` | `http://localhost:8002` | Server-Roles para las métricas globales, y para las de un servidor si no hay `SERVER_ROLES_URL` |
| `CHAT_ENGINE_URL` | `http://localhost:3000` | Chat: métricas de mensajes, actividad de un usuario y avisos en vivo |
| `AUTH_SERVICE_URL` | `http://localhost:8001` | Auth-User: la cuenta del usuario en los expedientes del backoffice |
| `INTERNAL_API_TOKEN` | (vacío) | Secreto compartido con Chat para `/internal/inbox/events` |
| `STATUS_GATEWAY_URL` | (vacío) | Base de Kong para sondear el estado. Sin ella, lo que se sondea vía Kong queda `unknown` |
| `STATUS_TLS_INSECURE` | `false` | `true` no verifica el certificado, solo en las sondas |
| `STATUS_POLL_INTERVAL_MS` | `15000` | Intervalo de sondeo (1000 a 3600000) |
| `STATUS_PROBE_TIMEOUT_MS` | `2000` | Timeout por sonda (100 a 60000, menor que el intervalo) |
| `EXPO_ACCESS_TOKEN` | (vacío) | Solo si el proyecto de Expo exige push autenticado |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | (vacío) | Push web (`npx web-push generate-vapid-keys`). Si falta alguna, queda apagado |

Un valor inválido en las `STATUS_*`, `CHAT_ENGINE_URL`, `CORE_SERVICE_URL` o `AUTH_SERVICE_URL` corta el arranque.

## Tests

```bash
npm run lint                 # ESLint con reglas de seguridad
npm run typecheck            # tsc --noEmit
npm audit --audit-level=high # dependencias (en el CI no bloquea)
docker compose up -d notification_db
DATABASE_URL=postgresql://postgres:password@localhost:5434/notification_db npm run test:coverage
```

`test:coverage` exige 85 % de cobertura; `npm test` corre sin medirla. Los tests necesitan PostgreSQL y cada
archivo usa un schema propio.

## API

El contrato está en [`docs/openapi.yaml`](docs/openapi.yaml), escrito a mano. El servicio no lo sirve (no hay
`/docs` ni Swagger UI). Los errores salen como `application/problem+json`.

| Recurso | Rutas | Acceso |
|---|---|---|
| Health | `GET /livez`, `GET /readyz` (PostgreSQL) | Público |
| Estado | `GET /api/v1/status` | Público |
| Estado detallado | `GET /api/v1/admin/status` | `staff` |
| Incidentes | `GET`/`POST /api/v1/admin/incidents`, `POST …/{id}/resolve` | `staff` |
| Métricas globales | `GET /api/v1/admin/metrics?from=&to=` | `staff` |
| Métricas de un servidor | `GET /api/v1/servers/{serverId}/metrics?days=` o `?from=&to=`, `&format=csv` | Dueño, `ADMINISTRATOR` o `MANAGE_SERVER` |
| Auditoría de un servidor | `GET /api/v1/servers/{serverId}/audit-logs?category=&action=&actor_id=&before=&limit=` | Dueño o moderador |
| Bandeja | `GET /api/v1/notifications`, `POST …/{id}/read`, `POST …/read-all` | Usuario |
| Preferencias | `GET …/notifications/preferences`, `PUT`/`DELETE …/preferences/{server\|channel\|thread}/{scopeId}` | Usuario |
| Push | `POST`/`DELETE …/notifications/push/devices`, `GET`/`PUT …/push/settings`, `GET …/push/vapid-public-key` | Usuario |

> Pendiente: en la auditoría de servidores `openapi.yaml` no coincide con el código (parámetros, categorías y
> forma de la respuesta). Vale lo que hace [`src/modules/audit`](src/modules/audit).

### Eventos (RabbitMQ)

No publica eventos. Consume del exchange `server.events`; cada cola tiene su DLQ (`<cola>.dlq`).

| Cola | Routing keys | Efecto |
|---|---|---|
| `notification_audit_events.v2` | `member.*`, `role.*`, `channel.*`, `category.*`, `server.*`, `invite.*`, `message.deleted_by_moderator` | Registro de auditoría del servidor |
| `notification_message_events` | `chat.message.created` | Avisos (bandeja, en vivo por Chat y push) |
| `notification_message_events` | `channel.deleted`, `server.deleted` | Borra avisos y preferencias de ese canal o servidor |

La bandeja borra al arrancar y cada 6 h las leídas de más de 30 días y todas las de más de 90.

## Deploy

[`.github/workflows/ci.yml`](.github/workflows/ci.yml), en push y PR a `main` y `develop`: lint, typecheck,
`npm audit` (informativo) y tests con cobertura; en push construye la imagen y la publica en
`ghcr.io/discordia-g12/notification-service`. En push a `main` la despliega en el nodo **realtime** con el
[workflow del orquestador](https://github.com/discordia-g12/discordia-orchestrator/blob/main/.github/workflows/deploy.yml),
que vuelve a la versión anterior si no queda sana.

## Documentación

- [ADR-001: Pipeline de CI](docs/ADR-001-pipeline-ci.md) — lint, tests, cobertura y análisis estático.
- [ADR-002: Estado de la plataforma](docs/ADR-002-estado-de-la-plataforma.md) — sondeo de `/readyz` vía Kong.
- [ADR-003: Incidentes y migraciones](docs/ADR-003-incidentes-y-migraciones.md) — runner propio y auditoría de staff.
- [ADR-004: Auditoría de servidores](docs/ADR-004-auditoria-de-servidores.md) — ingesta por eventos.
- [ADR-005: Métricas globales](docs/ADR-005-metricas-globales.md) — consulta síncrona a Chat y Server-Roles.
- [ADR-006: Exportación de métricas a CSV](docs/ADR-006-exportacion-metricas-csv.md).
- [ADR-007: Notificaciones y preferencias](docs/ADR-007-notificaciones-y-preferencias.md) — bandeja, reglas y entrega.
- [ADR-008: Push](docs/ADR-008-push.md) — Expo y Web Push.
- [ADR-009: Expedientes](docs/ADR-009-expedientes-de-investigacion.md) — expediente de usuario o servidor para el staff.
- [ADR-010: Reportes](docs/ADR-010-reportes.md) — reportar mensajes y usuarios, y la cola de los moderadores.
- [openapi.yaml](docs/openapi.yaml) — contrato HTTP.
