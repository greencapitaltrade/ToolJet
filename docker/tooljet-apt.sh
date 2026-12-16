#!/bin/sh
set -eu

if [ -z "${DEBIAN_APT_SOURCES:-}" ]; then
    exec apt-get "$@"
fi

sources=$(mktemp)
trap 'rm -f "$sources"' EXIT
printf '%s\n' "$DEBIAN_APT_SOURCES" > "$sources"
chmod 0644 "$sources"
apt-get -o "Dir::Etc::sourcelist=$sources" -o Dir::Etc::sourceparts=- \
    -o APT::Update::Error-Mode=any -o Acquire::AllowInsecureRepositories=false "$@"
