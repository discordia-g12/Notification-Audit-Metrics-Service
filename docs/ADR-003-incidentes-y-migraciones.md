# ADR-003: Incidentes de la plataforma y migraciones propias sobre `pg`

- **Estado:** Aceptado
- **Fecha:** 10/11/2026

## Contexto

La historia 74 pide que el staff publique incidentes (degradación o mantenimiento), que los usuarios vean un
aviso mientras estén activos y que desaparezca al resolverlos. Necesita persistencia, y el servicio no tenía
tablas ni herramienta de migraciones.

## Decisión

- **Migraciones propias:** SQL que solo avanza, en `src/db/migrations.ts`. Se aplican al arrancar con
  `pg_advisory_lock`, cada una en su transacción. Si una falla, el proceso no arranca y el deploy vuelve a la
  imagen anterior. Tienen que ser aditivas (la versión anterior debe arrancar con el esquema nuevo) y una ya
  desplegada no se edita.
- **El historial es la misma tabla:** un incidente resuelto no se borra ni se reabre.
- **Estado público combinado:** un mantenimiento activo gana; si no, `degraded` por incidente o sonda. La vista
  de staff sigue mostrando el sondeo crudo.
- **El aviso llega por polling** de `GET /api/v1/status` desde la web (cada 60 s), con una caché de 5 s sobre
  los activos.
- **La sugerencia de incidente la calcula el backoffice**, cruzando el sondeo con los activos.
- **Auditoría en la misma transacción** que cada publicación o cierre (`audit_logs`), sin pasar por Outbox: la
  acción ocurre en el propio servicio de auditoría.

## Alternativas descartadas

- **`node-pg-migrate`:** su versión actual es solo ESM y el servicio compila a CommonJS.
- **Knex o Prisma:** un query builder u ORM entero que no se usa.
- **SQL de inicio del compose:** solo corre en una base nueva y no existe en RDS.
- **Migrar en un job aparte:** otro paso y otra imagen; con el lock, migrar al arrancar es seguro.
- **Aviso por RabbitMQ y el WebSocket de Chat:** acopla el estado a Chat, justo cuando puede estar caído.
- **Borrar el incidente al resolverlo:** se pierde el historial.

## Consecuencias

- Un cambio de esquema es una entrada nueva en la lista de migraciones.
- Arrancar necesita PostgreSQL alcanzable y un usuario con permiso de `CREATE`.
- El aviso tiene hasta ~65 s de atraso.
- Si la base cae, el estado público muestra los últimos incidentes conocidos.
- El historial pagina por fecha de creación: dos incidentes del mismo milisegundo en el borde de una página
  podrían saltearse.
