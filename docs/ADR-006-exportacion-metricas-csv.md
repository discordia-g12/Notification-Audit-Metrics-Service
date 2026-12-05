# ADR-006: Exportar métricas de un servidor con `?format=csv` en el backend

- **Estado:** Aceptado
- **Fecha:** 15/11/2026

## Contexto

La historia "Exportar métricas" pide que quien administra un servidor descargue en CSV las métricas de un
período. Las métricas ya se calculaban en `GET /api/v1/servers/{serverId}/metrics`, consultando a Server-Roles
y Chat, con control de permisos y caché de 60 s.

## Decisión

- El mismo endpoint con `?format=csv`: hereda permisos, validación del período y caché.
- Una fila por día, separador coma y CRLF (RFC 4180), encabezados sin tildes ni espacios.
- Sin fila de totales: los miembros activos no se pueden sumar entre días.
- Si una fuente no respondió, `503` y no hay archivo: fuera de la plataforma no se vería que faltan datos.
- La confirmación previa es de la interfaz; el backend no guarda nada por exportación.

## Alternativas descartadas

- **Generar el CSV en el navegador:** el formato quedaría en cada cliente y no se podría pedir con `curl`.
- **Ruta `/metrics/export`:** exigía cambiar el ruteo de Kong y duplicaba permisos, período y caché.
- **Negociar por `Accept: text/csv`:** un enlace sin headers no lo puede pedir.
- **Columnas vacías con un header de aviso:** el header se pierde al guardar el archivo.
- **Exportación asíncrona:** son 366 filas como máximo.

## Consecuencias

- No cambian Gateway, Server-Roles ni Chat.
- Exportar el período que se está viendo reutiliza la caché.
- La app mobile no exporta: necesita `expo-file-system` y `expo-sharing`.
