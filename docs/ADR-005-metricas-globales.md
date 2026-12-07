# ADR-005: Métricas globales por consulta síncrona a Chat y Server-Roles

- **Estado:** Aceptado
- **Fecha:** 11/11/2026

## Contexto

El staff necesita usuarios activos, servidores creados y mensajes enviados en toda la plataforma, en un período
que elige. Los datos viven en las bases de Chat y Server-Roles, y no había eventos por mensaje enviado ni por
servidor creado de los que derivar los conteos.

## Decisión

- Este servicio agrega en el momento: llama en paralelo a las rutas `/internal/metrics/*` de ambos, con 2 s de
  timeout cada una. Esas rutas no pasan por Kong.
- **Usuario activo:** envió al menos un mensaje (canal o DM) en el período. Mensajes enviados incluye los
  borrados después.
- Período `[from, to)`, por defecto los últimos 30 días y como máximo 366.
- **Respuesta parcial antes que error:** si una fuente falla, sus campos van en `null` con `partial: true` y la
  respuesta es `200`.
- Caché en memoria de 60 s, solo de respuestas completas.
- Solo `staff`, chequeado en Kong y de nuevo en el servicio.

## Alternativas descartadas

- **Consumir eventos y llevar contadores:** habría que crear los eventos en dos productores, no habría historia
  previa al deploy y los usuarios activos de un período arbitrario no salen de un contador.
- **Leer las bases ajenas:** acopla a dos esquemas; cada servicio es dueño de sus datos.
- **Que la WebApp llame a cada servicio:** más rutas de staff en Kong y la lógica repetida en el cliente.
- **Prometheus:** es para señales operacionales y no guarda datos de negocio por usuario.
- **`503` si falla una fuente:** el staff perdería también los datos que sí llegaron.

## Consecuencias

- Datos al día (hasta 60 s) sin tablas nuevas.
- Un servidor creado y borrado dentro del período no cuenta.
- Con una fuente lenta o caída, la respuesta tarda hasta 2 s y llega parcial.
- El despliegue tiene que pasar `CHAT_ENGINE_URL` y `CORE_SERVICE_URL`.
- Las rutas `/internal/metrics/*` no tienen autenticación propia: las protege que Kong no las exponga.
- Cada réplica tiene su propia caché.
