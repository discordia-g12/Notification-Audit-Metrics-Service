# ADR-009: Expedientes de investigación armados en este servicio

- **Estado:** Aceptado
- **Fecha:** 06/12/2026

## Contexto

La historia optativa de expedientes pide que el staff vea, en un solo lugar, todo lo relevante de un usuario o de
un servidor antes de suspender o eliminar. Los datos están repartidos: la cuenta en Auth-User, los servidores y su
suspensión en Server-Roles, los mensajes en Chat y las acciones de moderación en el registro de auditoría de este
servicio (`server_audit_logs`).

## Decisión

- Este servicio arma el expediente, igual que las métricas globales (ADR-005): consulta en paralelo endpoints
  `/internal/*` de los otros servicios (no pasan por Kong), con 2 s de timeout cada uno.
  - Auth-User: `GET /internal/users/{id}/account`. Va primero: resuelve un alias al id canónico, el que usan los
    demás. `AUTH_SERVICE_URL` apunta al nodo edge (regla de SG `edge-tcp-8001-realtime`).
  - Server-Roles: `GET /internal/users/{id}/servers` y `GET /internal/servers/{id}/summary`.
  - Chat: `GET /internal/metrics/users/{id}` (cantidades y fecha del último mensaje, nunca el contenido).
  - La actividad de un servidor es la misma de sus métricas (`collectServerActivityMetrics`).
  - Moderación: `server_audit_logs` por `target_id` (usuario, en cualquier servidor; índice `idx_audit_target`)
    o por `server_id` (servidor). Solo ban, unban, expulsión, silencio y mensaje borrado; las 50 más recientes y
    un resumen que cuenta todas.
- **Respuesta parcial antes que error:** si una fuente falla, esa parte va en `null` con `partial: true`. Las
  excepciones son la cuenta del usuario que Auth no conoce (`404`) y el servidor: si Server-Roles no lo encuentra
  es `404`, y si no responde es `503`, porque sin el servidor no hay nada que investigar.
- **Reportes** (ADR-010): los que recibió el usuario en cualquier servidor, o los del servidor; un resumen (total y
  pendientes) y los 50 más recientes, con la copia del mensaje reportado.
- Solo lectura y solo `staff`, chequeado en Kong (`admin-cases`) y de nuevo acá. Suspender, reactivar y eliminar
  siguen en sus endpoints de Auth y Server-Roles; el backoffice los ofrece desde el expediente.
- Sin caché: el staff abre un expediente para decidir, y tiene que ver el estado actual.

## Alternativas descartadas

- **Que el backoffice llame a cada servicio:** harían falta rutas de staff nuevas en Kong para cada dato y la
  lógica de agregar y de tolerar fallas quedaría en el cliente.
- **Guardar una copia del expediente:** se desactualiza; los datos ya viven en sus servicios.
- **Mostrar el contenido de los mensajes:** no hace falta para decidir y expone conversaciones privadas (DMs).
