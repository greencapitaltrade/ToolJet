#!/bin/sh
set -eu

if [ -f scripts/prepare-rollout-assets.test.mjs ]; then
  node --test scripts/prepare-rollout-assets.test.mjs
fi

npm ci --prefix server --no-audit --no-fund
cd server
set -- \
  test/modules/auth/unit/configured-oidc.spec.ts \
  test/modules/data-queries/unit/oidc-rest.spec.ts \
  test/modules/migrations/unit/migration-authoring-rules.spec.ts \
  test/modules/session/unit/configured-oidc-actor.spec.ts
if [ -f test/modules/auth/unit/configured-oidc-workspace-settings.spec.ts ]; then
  set -- "$@" \
    test/modules/auth/unit/configured-oidc-config.spec.ts \
    test/modules/auth/unit/configured-oidc-workspace-settings.spec.ts
fi
# This slice exercises mocked identity sources and static migration rules.
NODE_ENV=test TOOLJET_EDITION=ce SKIP_GLOBAL_SETUP=true \
  ./node_modules/.bin/jest --config jest.config.ts --runInBand --runTestsByPath "$@"
