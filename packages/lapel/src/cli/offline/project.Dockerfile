# A project's frozen dependencies on top of a pinned browser environment.
ARG ENVIRONMENT
FROM ${ENVIRONMENT}
COPY --chown=bun:bun . .
ARG PROJECT
RUN if [ -n "$PROJECT" ]; then set -- --filter "./$PROJECT"; fi; \
    bun install --frozen-lockfile --ignore-scripts "$@"
