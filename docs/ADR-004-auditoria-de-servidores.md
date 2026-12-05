# ADR-004: Auditoría de servidores en este servicio, alimentada por eventos

- **Estado:** Aceptado
- **Fecha:** 10/11/2026

## Contexto

La historia 61 exige un registro histórico inmutable de las acciones de moderación de cada servidor (miembros,
roles, canales, categorías, configuración, invitaciones y mensajes borrados por moderadores), visible solo para
el dueño y quienes moderan. Las acciones ocurren en Server-Roles y en Chat. Se apoya en el
[patrón Outbox](https://github.com/discordia-g12/org-docs/blob/main/docs/architecture/decisions/0004-asynchronous-communication-and-outbox-pattern.md).

## Decisión

- Este servicio guarda el registro en su propia tabla (`server_audit_logs`), separada de la auditoría de staff.
- Los productores publican por su Outbox en `server.events`; un consumidor propio ingesta con cola durable,
  `prefetch(10)` y DLQ. El id del evento es único, así una entrega repetida no duplica.
- Sin RabbitMQ el servicio arranca igual y reintenta con backoff.
- Los permisos se verifican en el momento contra Server-Roles (dueño o permiso de moderación).
- La consulta pagina por cursor de fecha, no por `offset`.
- La cola original no tenía DLQ y RabbitMQ no permite agregársela: se reemplazó por
  `notification_audit_events.v2`, y el consumidor retira la vieja al conectar.

## Alternativas descartadas

- **Guardar la auditoría en Server-Roles:** carga su base transaccional con historial y obliga a Chat a
  llamarlo.
- **Reutilizar `audit_logs` de staff:** es global; esta se filtra por servidor y guarda otras categorías y
  cambios.
- **Registrar por HTTP síncrono:** si este servicio cae, frena la moderación.
- **Paginar por `offset`:** con inserciones frecuentes saltea o repite filas.

## Consecuencias

- La ingesta es eventual.
- Lo que no se puede procesar queda en la DLQ y hay que revisarlo a mano.
- Consultar el registro depende de que Server-Roles responda (`503` si no).
- La tabla se crea al arrancar fuera del runner de [ADR-003](ADR-003-incidentes-y-migraciones.md): un cambio de
  esquema tiene que pasar por una migración.
- El cursor es solo la fecha: registros con el mismo instante en el borde de una página podrían saltearse.
