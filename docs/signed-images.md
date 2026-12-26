# Signed releases

Publishing is off by default. The owner must first approve the package destination, its visibility and public signing records. Setting the repository variable `PUBLISH_SIGNED_IMAGES` to `true` opts in for subsequent successful main push runs of the Modern Backend CI/CD Pipeline. Remove the variable to stop new releases.

Changes to the release workflow exercise the build with read-only access on pull requests. The build produces a single OCI index, including amd64, arm64, BuildKit provenance and SBOM attestations. Both platform images must pass the existing critical-finding policy and readiness checks. Only the publication job receives package-write and OIDC permissions. It checks the archive again before login, copies the index without rewriting digests, verifies remote bytes and uses the workflow identity to sign the immutable reference. A failed signing step can leave an unsigned commit tag in GHCR. Only deploy a digest that passes verification.

```sh
cosign verify --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity 'https://github.com/zznam/modern-backend-lab/.github/workflows/signed-images.yml@refs/heads/main' \
  "ghcr.io/zznam/modern-backend-lab@$DIGEST"
```

Use the verified reference in the production overlay after separately approving the deployment. Keep the previous verified digest for rollback.
