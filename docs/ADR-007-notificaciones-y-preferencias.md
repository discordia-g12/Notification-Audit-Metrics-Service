# ADR-007: Bandeja y preferencias propias, alimentadas por `chat.message.created`

- **Estado:** Aceptado
- **Fecha:** 23/11/2026

## Contexto

La historia "Responder en un hilo" pide avisar a quienes participan según sus preferencias, y la épica de
notificaciones (silenciar, preferencias, push) tenía que sumarse sin rehacer el esquema. Chat sabe quién
participa pero no a quién le interesa; el tiempo real vive en Chat; el nodo realtime es chico (96 MB de heap).
Contrato entre servicios:
[ADR 0017](https://github.com/discordia-g12/org-docs/blob/main/docs/architecture/decisions/0017-notificaciones-in-app.md).

## Decisión

- **Cola propia con DLQ y `prefetch(10)`**, separada de la de auditoría.
- **Tres pasos:** calcular candidatos y motivo (`mention` > `dm` > `thread_reply` > `message`, nunca el autor);
  aplicar preferencias con funciones puras; guardar y entregar. Lo que no viene en el evento (miembros de
  `@everyone`, de un rol o con nivel `all`) se pide a Server-Roles.
- **Preferencias** por servidor, canal (también DM) o hilo. Nivel (`all`, `mentions`, `none`) y silencio son
  datos separados. Aplica la más específica; por defecto `mentions` en servidores y `all` en DMs; un silencio
  vigente silencia lo de abajo.
- **La bandeja es la fuente de verdad**, sin duplicados por evento y usuario.
- **Aviso en vivo por el inbox de Chat**, un intento, después de guardar.
- **Canales privados:** en mensajes de servidor los candidatos se filtran por visibilidad en Server-Roles. Si no
  responde, el evento va a la DLQ: nunca se avisa sin filtrar.
- **Retención:** leídas 30 días, todas 90.

## Alternativas descartadas

- **Que Chat decida a quién avisar:** tendría que leer preferencias en cada mensaje.
- **Reutilizar la cola de auditoría:** una falla de un consumidor frenaría al otro.
- **WebSocket propio:** duplica la infraestructura de tiempo real.
- **El silencio como un nivel más:** al reactivar no se sabría a qué nivel volver.
- **Fan-out en Chat:** el evento crecería con cada destinatario.
- **Reintentar el aviso en vivo:** podría salir dos veces; la bandeja ya lo guarda.

## Consecuencias

- Una entrega repetida no duplica; lo que falla queda en la DLQ y se reencola a mano.
- Si falla el aviso en vivo, el usuario lo ve al refrescar la bandeja.
- El consumidor recibe todos los mensajes. Los de servidor con algún candidato llaman a Server-Roles.
- Las preferencias de hilos de un canal borrado quedan hasta que se borra el servidor.
- Push se engancha en la entrega: [ADR-008](ADR-008-push.md).
