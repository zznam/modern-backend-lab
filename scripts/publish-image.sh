#!/usr/bin/env bash
# Tests, scans, signs and names an image that is already in the registry, in that order.
# Usage: publish-image.sh <repository>@sha256:<digest> <tag>...
#
# Every step names the image by its digest. It gets a tag last, so a tag never points to an image that
# failed a step. COSIGN_SIGN_ARGS and COSIGN_VERIFY_ARGS choose the identity that signs.
set -euo pipefail

image=$1; shift
[[ $image =~ ^[a-z0-9./:_-]+@sha256:[0-9a-f]{64}$ ]] || { echo "Name the image by its digest" >&2; exit 2; }
[ $# -gt 0 ] || { echo "Name at least one tag" >&2; exit 2; }
repository=${image%@*}
digest=${image#*@}
work=$(mktemp -d)
trap 'docker rm -f publish-smoke >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
read -ra sign_args <<< "${COSIGN_SIGN_ARGS:?}"
read -ra verify_args <<< "${COSIGN_VERIFY_ARGS:?}"

docker buildx imagetools inspect --raw "$image" > "$work/index.json"
for platform in ${PLATFORMS:-linux/amd64 linux/arm64}; do
  echo "== $platform"
  # The digest covers a list with one image for each platform. Each is pulled by the digest in that list.
  part=$(jq -r --arg platform "$platform" '.manifests[] | select("\(.platform.os)/\(.platform.architecture)" == $platform) | .digest' "$work/index.json")
  [[ $part =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "The image has no $platform version" >&2; exit 1; }
  local_tag=publish-check:${platform##*/}
  docker pull --quiet --platform "$platform" "$repository@$part"
  docker tag "$repository@$part" "$local_tag"

  docker run -d --name publish-smoke --platform "$platform" -e JWT_SECRET="$(openssl rand -hex 32)" \
    --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges "$local_tag" >/dev/null
  ready=
  for _ in $(seq 1 60); do
    if docker exec publish-smoke wget -q -O /dev/null http://127.0.0.1:4000/api/v1/ready 2>/dev/null; then ready=yes; break; fi
    sleep 1
  done
  [ -n "$ready" ] || { docker logs publish-smoke; echo "The $platform image did not become ready" >&2; exit 1; }
  docker rm -f publish-smoke >/dev/null

  # The scanner reads a copy, so it gets neither the Docker socket nor the registry's token.
  docker save --platform "$platform" -o "$work/image.tar" "$local_tag"
  docker run --rm -v "$work/image.tar:/scan/image.tar:ro" "${TRIVY_IMAGE:?}" image \
    --input /scan/image.tar --severity CRITICAL --ignore-unfixed --exit-code 1 --no-progress
done

cosign sign --yes "${sign_args[@]}" "$image"
cosign verify "${verify_args[@]}" "$image" > /dev/null

for tag in "$@"; do
  docker buildx imagetools create --tag "$repository:$tag" "$image"
  tagged=$(docker buildx imagetools inspect "$repository:$tag" --format '{{.Manifest.Digest}}')
  [ "$tagged" = "$digest" ] || { echo "$repository:$tag is $tagged, but $digest was scanned" >&2; exit 1; }
done
echo "Published $repository:$1 as $digest"
