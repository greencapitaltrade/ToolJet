#!/busybox/sh
set -eu

mode=$1
case "$mode" in raw|candidate|bridge) ;; *) exit 1 ;; esac
printf '%s\n' "$STAGING_IMAGE_REPOSITORY" | grep -Eq '^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com/[a-z0-9]+([._/-][a-z0-9]+)*$'
baseline=${STAGING_BASELINE_RUNTIME:-}
candidate=${STAGING_CANDIDATE_RUNTIME:-}
if [ "$mode" = raw ]; then
  test -z "$baseline$candidate"
else
  case "$candidate" in "$STAGING_IMAGE_REPOSITORY"@*) ;; *) echo 'Expected the staging build result' >&2; exit 1 ;; esac
  printf '%s\n' "${candidate#*@}" | grep -Eq '^sha256:[a-f0-9]{64}$'
  if [ -z "$baseline" ]; then
    if [ "$mode" = candidate ]; then printf '%s' "$candidate" > "$IMAGE_RESULT"; else : > "$IMAGE_RESULT"; fi
    exit 0
  fi
  registry=${STAGING_IMAGE_REPOSITORY%%/*}
  case "$baseline" in "$registry"/*) ;; *) echo 'Expected a baseline from the approved registry' >&2; exit 1 ;; esac
  printf '%s\n' "${baseline#*/}" | grep -Eq '^[a-z0-9]+([._/-][a-z0-9]+)*@sha256:[a-f0-9]{64}$'
  test "${baseline##*@}" != "${candidate##*@}"
fi

source_sha=$(cat "$SOURCE_SHA_RESULT")
printf '%s\n' "$source_sha" | grep -Eq '^[a-f0-9]{40}$'
printf '%s\n' "$BUILD_POD_UID" | grep -Eq '^[a-f0-9-]{36}$'
image_tag="staging-${source_sha}-${BUILD_POD_UID}"
case "$mode" in candidate) image_tag="$image_tag-paired" ;; bridge) image_tag="$image_tag-bridge" ;; esac
set -- --context=/workspace/source --destination="$STAGING_IMAGE_REPOSITORY:$image_tag" \
  --digest-file=/workspace/image-digest --ignore-path=/product_uuid --single-snapshot

if [ -n "$baseline" ]; then
  target=paired-candidate
  if [ "$mode" = bridge ]; then target=bridge; fi
  set -- "$@" --dockerfile=docker/staging-asset-pairing.Dockerfile --target="$target" --skip-unused-stages=true \
    --build-arg="BASELINE_RUNTIME=$baseline" --build-arg="CANDIDATE_RUNTIME=$candidate" \
    --label="io.greencapitaltrade.tooljet.asset-pairing.revision=$source_sha" \
    --label="io.greencapitaltrade.tooljet.asset-pairing.baseline=$baseline" \
    --label="io.greencapitaltrade.tooljet.asset-pairing.candidate=$candidate"
else
  case "$NPM_CONFIG_REGISTRY" in *[!a-z0-9.:/-]*) exit 1 ;; esac
  if ! printf '%s\n' "$NPM_CONFIG_REGISTRY" | grep -Eq '^https?://[a-z0-9.-]+(:[0-9]+)?/repository/npm-group/$'; then
    echo 'Expected an anonymous Nexus npm-group URL' >&2
    exit 1
  fi
  set -- "$@" --dockerfile=docker/ce-production.Dockerfile \
    --build-arg="NPM_CONFIG_REGISTRY=$NPM_CONFIG_REGISTRY" \
    --label="org.opencontainers.image.revision=$source_sha"
fi

cp /tekton/creds/.docker/config.json /kaniko/.docker/config.json
rm -f /workspace/image-digest
/kaniko/executor "$@"
image_digest=$(cat /workspace/image-digest)
printf '%s\n' "$image_digest" | grep -Eq '^sha256:[a-f0-9]{64}$'
printf '%s@%s' "$STAGING_IMAGE_REPOSITORY" "$image_digest" > "$IMAGE_RESULT"
