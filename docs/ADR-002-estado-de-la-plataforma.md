# ADR-002: Estado de la plataforma por sondeo de `/readyz` a través de Kong

- **Estado:** Aceptado
- **Fecha:** 03/11/2026

## Contexto

La historia 74 pide una página de estado: cualquiera, con o sin sesión, ve si los servicios funcionan. Cada
servicio ya expone `/readyz`. Este servicio corre en el nodo realtime, los demás están repartidos en tres nodos
y Kong (edge) ya los alcanza a todos. En producción Kong sirve TLS con el Origin Certificate de Cloudflare, que
Node no valida.

## Decisión

- La fuente es el `/readyz` de cada servicio a través de Kong, con una sola URL configurable
  (`STATUS_GATEWAY_URL`). Este servicio se mide a sí mismo sin pasar por Kong.
- Un monitor sondea en paralelo cada 15 s (timeout 2 s) y guarda el resultado en memoria. Una request nunca
  dispara sondas.
- `2xx` es `operational`; timeout, error o no-2xx, `degraded`; sin chequear o sin configurar, `unknown`.
- Dos vistas: una pública (solo nombre y estado) y una de staff con detalle técnico. El servicio vuelve a
  chequear el rol además de Kong.
- Los errores son códigos fijos: nunca sale el mensaje del driver ni el body del upstream, que pueden traer IPs
  o usuarios internos.
- La verificación TLS se puede desactivar solo en las sondas (`STATUS_TLS_INSECURE`): son GET sin credenciales
  a una IP privada.

## Alternativas descartadas

- **Prometheus como fuente:** vive en el nodo infra, no es alcanzable desde realtime, y la página pública
  dependería del stack de observabilidad.
- **Sondear en cada request:** siete requests por visita; fácil de abusar.
- **Una URL por servicio:** una variable por servicio y conocer cada nodo, sin probar el camino real de las requests.
- **Agregar la CA de Cloudflare a la imagen:** el certificado es para el dominio, no para la IP privada, y el
  local es autofirmado.

## Consecuencias

- La WebApp tiene un contrato estable (ids, nombres y orden de los servicios).
- El estado tiene hasta un intervalo de atraso y se pierde al reiniciar (`unknown` hasta la primera ronda).
- Si cae Kong, todo lo sondeado a través de él figura `degraded` aunque esté sano.
- Cada réplica sondea por su cuenta.
- El historial y los incidentes se resolvieron en [ADR-003](ADR-003-incidentes-y-migraciones.md).
