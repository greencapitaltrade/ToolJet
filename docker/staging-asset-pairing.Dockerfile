ARG BASELINE_RUNTIME
ARG CANDIDATE_RUNTIME

FROM ${BASELINE_RUNTIME} AS baseline
FROM ${CANDIDATE_RUNTIME} AS candidate

FROM node:22.23.4@sha256:7702d8aa4d5910871692af4480eb3ba86f23047a6417a44d857d06c95d060d3f AS assets
WORKDIR /rollout
COPY scripts/prepare-rollout-assets.mjs ./prepare-rollout-assets.mjs
COPY --from=baseline /app/frontend/build /rollout/baseline
COPY --from=candidate /app/frontend/build /rollout/candidate
RUN node prepare-rollout-assets.mjs baseline candidate paired

FROM baseline AS bridge
COPY --from=assets --chown=appuser:0 /rollout/paired/baseline/ /app/frontend/build/

FROM candidate AS paired-candidate
COPY --from=assets --chown=appuser:0 /rollout/paired/candidate/ /app/frontend/build/
