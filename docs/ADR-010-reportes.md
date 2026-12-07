# ADR-010: Reportes de mensajes y usuarios en este servicio

- **Estado:** Aceptado
- **Fecha:** 06/12/2026

## Contexto

La historia #62 pide que un miembro reporte un mensaje o a un usuario con un motivo, que los moderadores del
servidor lo reciban para revisarlo (CA 1) y que no se pueda reportar dos veces lo mismo mientras haya un reporte
pendiente de la misma persona (CA 2). El expediente del backoffice (ADR-009) muestra los reportes recibidos.

## Decisión

- Los reportes viven acá, en la tabla `reports`: este servicio ya tiene la bandeja de notificaciones, el push y el
  registro de auditoría, y arma los expedientes. Rutas: `POST`, `GET` y `PATCH /api/v1/servers/{id}/reports[/{id}]`
  (ruta `server-reports` de Kong, cualquier usuario autenticado).
- **Quién puede:** reportar, cualquier miembro (Server-Roles `/internal/servers/{id}/members/{user}/permissions`); ver
  la cola y revisarla, el dueño y quienes tienen algún permiso de moderación (los mismos de `can_moderate`).
- **Mensajes:** se lee de Chat (`/internal/messages/{id}`) y se verifica con Server-Roles (`/internal/channels/{id}/access`)
  que quien reporta ve ese canal y que es de ese servidor. Un mensaje que no ve, uno de un DM o uno borrado dan `404`,
  igual que uno que no existe. Se guarda una copia del texto: los moderadores lo ven aunque el autor lo borre.
- **CA 2:** índice único parcial `(server_id, reporter_id, target_type, mensaje o usuario) WHERE status = 'pending'`.
  El servicio lo consulta antes para responder `409` con un mensaje claro, y el índice cubre dos envíos simultáneos.
  Un reporte revisado (`resolved` o `dismissed`) deja reportar de nuevo.
- **CA 1:** al crearlo, un aviso con motivo `report` en la bandeja de cada moderador (menos quien reportó), y después
  el inbox de Chat y el push, igual que los demás avisos. No pasa por las preferencias de notificación: es parte de
  moderar. En ese aviso `messageId` es el id del reporte y `channelId` el canal del mensaje (`''` si se reportó a un
  usuario); abrirlo lleva a la cola de reportes. Si el aviso falla, el reporte queda igual en la cola.
- No se avisa al reportado ni se le muestra quién lo reportó. Si el reportado modera, tampoco le llega el aviso, no ve
  esos reportes en la cola (ni cuentan en sus pendientes) y no los puede revisar (`404`, como si no existieran): los
  revisa otro moderador o el dueño.
- **Abuso:** hasta 10 reportes por persona y servidor cada 10 minutos; después, `429` con `Retry-After`. Frena que un
  miembro inunde de avisos a los moderadores (el rate limiting de Kong es por IP y más amplio).
- **Riesgo aceptado:** un moderador ve la copia de un mensaje reportado aunque no tenga acceso a ese canal privado.
  Revisar exige ver qué se reportó, y quien modera ya puede actuar sobre el autor.

## Alternativas descartadas

- **Reportes en Server-Roles:** tiene la membresía, pero no la bandeja ni el push, y los expedientes se arman acá.
- **Evento por RabbitMQ:** el que reporta necesita la respuesta en el momento (sobre todo el `409` del CA 2).
- **Guardar solo el id del mensaje:** si el autor lo borra, el moderador se queda sin saber qué se reportó.
