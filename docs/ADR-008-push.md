# ADR-008: Push con Expo en mobile y Web Push (VAPID) en la web

- **Estado:** Aceptado
- **Fecha:** 23/11/2026

## Contexto

La historia "Notificaciones push" pide avisar fuera de la app lo mismo que entra en la bandeja, con un
interruptor general por usuario. La bandeja es la fuente de verdad, el contrato de `chat.message.created` no
cambia y el nodo realtime es chico: sin colas en memoria ni reintentos largos.

## Decisión

- Es un paso más de la entrega ([ADR-007](ADR-007-notificaciones-y-preferencias.md)): solo con avisos nuevos,
  que ya pasaron las preferencias, para los cuatro motivos.
- Mobile usa la Expo Push API con `fetch`; la web, `web-push` con VAPID.
- Un intento. Los dispositivos que el proveedor da por muertos se borran.
- Hasta 10 dispositivos por usuario. Un token que registra otro usuario pasa a él. Sin configuración, push está
  activado.
- El backend manda siempre; el cliente oculta el aviso si está en primer plano.
- **SSRF:** el `endpoint` web lo elige el cliente, así que solo se aceptan los servicios de push de los
  navegadores, por `https`.

## Alternativas descartadas

- **`expo-server-sdk`:** para un POST en lotes alcanza `fetch`.
- **FCM y APNs directo:** pide credenciales por plataforma que Expo ya maneja.
- **Consultar presencia en Chat:** una llamada más y una carrera; el cliente ya lo sabe.
- **Reintentar:** podría llegar dos veces.
- **Leer los receipts de Expo:** requiere guardar tickets y otro job.
- **No mandar push del motivo `message`:** el usuario pidió `all` a propósito.
- **Aceptar cualquier `endpoint`:** abre SSRF desde la red privada.

## Consecuencias

- Apagar push no cambia la bandeja ni los contadores.
- El nodo realtime necesita salida HTTPS a Expo y a los servicios de los navegadores.
- Cambiar las claves VAPID invalida todas las suscripciones web.
- Un `@everyone` grande manda un push por dispositivo de cada miembro.
- Pendiente: borrar dispositivos que nunca se dan de baja ni fallan.
- Pendiente: el preview puede verse en la pantalla bloqueada.
