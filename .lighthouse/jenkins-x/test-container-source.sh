#!/bin/sh
set -eu

workspace_login=false
if [ -f scripts/prepare-rollout-assets.mjs ] || \
   [ -f server/src/modules/auth/oauth/configured-oidc.workspace-settings.ts ] || \
   [ -f server/migrations/1795444800000-AddConfiguredOidcWorkspaceSettings.ts ]; then
  workspace_login=true
  test -f scripts/prepare-rollout-assets.test.mjs
  node --test scripts/prepare-rollout-assets.test.mjs
fi

npm ci --prefix plugins --no-audit --no-fund
NODE_ENV=production npm --prefix plugins run build

cd server
set -- \
  test/modules/auth/unit/configured-oidc.spec.ts \
  test/modules/data-queries/unit/data-queries-util-service-metadata.spec.ts \
  test/modules/migrations/unit/migration-authoring-rules.spec.ts \
  test/modules/session/unit/configured-oidc-actor.spec.ts
if [ "$workspace_login" = true ]; then
  set -- "$@" \
    test/modules/auth/unit/configured-oidc-config.spec.ts \
    test/modules/auth/unit/configured-oidc-workspace-settings.spec.ts
fi
for spec do
  test -f "$spec"
done

npm ci --no-audit --no-fund
# This slice exercises mocked identity sources and static migration rules.
NODE_ENV=test TOOLJET_EDITION=ce SKIP_GLOBAL_SETUP=true \
  ./node_modules/.bin/jest --config jest.config.ts --runInBand --runTestsByPath "$@"
