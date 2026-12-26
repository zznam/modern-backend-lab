#!/usr/bin/env bash
set -euo pipefail
[[ $(kubectl config current-context) == kind-"$1" ]]
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
curl -fsSL --retry 3 https://github.com/kubernetes-sigs/metrics-server/releases/download/v0.8.0/components.yaml -o components.yaml
echo 'ff64d1a13b9ac3b0635f0dd985815fb44c23eed4706c04e5db1daadf6bc0a83b  components.yaml' | shasum -a 256 -c -
kubectl apply -f components.yaml
# Only for kind's ephemeral, self-signed kubelets.
kubectl -n kube-system patch deploy metrics-server --type=json \
  -p='[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]'
