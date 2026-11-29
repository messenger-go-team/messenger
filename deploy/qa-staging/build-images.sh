#!/usr/bin/env bash
set -Eeuo pipefail

if [[ $# != 1 ]]; then
    printf 'Usage: bash deploy/qa-staging/build-images.sh OUTPUT_DIRECTORY\n' >&2
    exit 64
fi

mkdir -p -- "$1"
out=$(cd -- "$1" && pwd -P)
cd -- "$(dirname -- "$0")/../.."
if [[ -n $(git status --porcelain --untracked-files=all) ]]; then
    printf 'Build the QA bundle from a clean checkout\n' >&2
    exit 1
fi
revision=$(git rev-parse HEAD)
label="org.opencontainers.image.revision=$revision"
images=()

build() {
    local component=$1
    shift
    local image="messenger-qa-$component:$revision"
    docker build --platform linux/amd64 --label "$label" --tag "$image" "$@" .
    images+=("$image")
}

for service in auth history chat; do
    build "$service" --file "services/$service/Dockerfile"
done
build tools --build-arg "QA_REVISION=$revision" --file deploy/qa-staging/tools.Dockerfile
build web --build-arg "QA_REVISION=$revision" --file deploy/qa-staging/gateway.Dockerfile
build postgres --file - <<'DOCKERFILE'
FROM postgres:18-alpine
DOCKERFILE

printf '%s\n' "$revision" > "$out/revision.txt"
docker save "${images[@]}" | gzip -1 > "$out/images.tar.gz"
(
    cd -- "$out"
    sha256sum images.tar.gz revision.txt > SHA256SUMS
)
