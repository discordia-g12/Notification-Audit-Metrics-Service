# ADR-001: Pipeline de CI con cobertura mínima y análisis estático

> **Revisar:** según la guía de documentación esto no es una decisión de diseño (configuración de CI). Se
> conserva por el pedido del enunciado de documentar el pipeline.

- **Estado:** Aceptado
- **Fecha:** 15/09/2026

## Contexto

El enunciado exige un CI en cada push que bloquee el merge si fallan los tests, con cobertura mínima del 70 %
en los backends, recomienda SAST y pide CD documentado. Era el arranque del repo: solo el servidor y los health
checks.

## Decisión

- Tests con `node:test` (vía `tsx --test`) y `c8` con mínimo de 85 %, igual que los otros servicios Node.
- SAST con `eslint-plugin-security` dentro del lint, más `npm audit --audit-level=high` informativo.
- Los tests corren contra un PostgreSQL real, como service container.
- PostgreSQL con `pg` directo, sin ORM, y `/readyz` con timeout desde el primer commit.
- El job `test` es el que se exige para mergear. El merge nunca es automático.
- El CD quedó fuera de esta decisión: faltaba elegir la plataforma de despliegue.

## Alternativas descartadas

- **Prisma o Kysely:** traen su propio sistema de migraciones; excedían el esqueleto.
- **`npm audit` bloqueante:** había vulnerabilidades conocidas en dependencias que habrían frenado todo merge.

## Consecuencias

- La lógica nueva necesita tests reales para sostener el umbral.
- Las migraciones quedaron sin resolver acá: ver [ADR-003](ADR-003-incidentes-y-migraciones.md).
- El CD se agregó después: `ci.yml` publica la imagen en GHCR y despliega desde `main` con el workflow del
  orquestador.
