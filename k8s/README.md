# Kubernetes overlays

Run these commands from the repository root. Rendering only needs kubectl with Kustomize.

## Local

Build the image with `docker build -t modern-backend-lab:local .` and load it onto the local nodes. Run `kubectl kustomize k8s/overlays/local > local.yaml` outside any directory you plan to commit. The Secret in this output is a template. Supply disposable database URLs and a fresh JWT secret before applying it to your local cluster. Local traffic goes directly to the Service without an ingress proxy.

## Production

The checked-in overlay uses a deliberately unresolvable image and hostname and a zero digest for schema validation. Never deploy that fixture. Copy the tree to a temporary directory, set the approved image repository and actual SHA-256 registry digest in `overlays/production/kustomization.yaml`, and replace both occurrences of `lab.example.invalid` in `overlays/production/ingress.yaml` with the TLS hostname.

```sh
work=$(mktemp -d)
cp -R k8s "$work/"
# Edit the two production files under "$work/k8s" before rendering.
kubectl kustomize "$work/k8s/overlays/production" > "$work/production.yaml"
node k8s/check-production.mjs "$work/production.yaml"
```

Inspect the output, including the host, digest, ingress class and certificate issuer. The guard checks digest format and rejects mutable images, embedded Secrets and placeholder credentials. Verify the image exists separately.

Create `backend-lab-secrets` in the target namespace through your secret manager. For a protected environment file containing `JWT_SECRET`, `DATABASE_URL` and `REDIS_URL`, use `kubectl create secret generic backend-lab-secrets --from-env-file="$SECRET_FILE" --namespace="$NAMESPACE"`. Keep this file outside the repository. The production overlay never supplies or replaces that Secret.
