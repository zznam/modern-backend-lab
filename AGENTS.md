# Working in this repository

- Follow [CONTRIBUTING.md](CONTRIBUTING.md) for setup and [the roadmap](docs/roadmap/README.md) for area ownership, dependencies and completion criteria.
- Check the active branch and existing edits first. Keep unrelated work intact. Use an isolated worktree when sharing a checkout.
- Recheck the current behavior before starting an item. Add a regression test and run the checks relevant to the change. Report failures and skipped checks separately.
- Use disposable data stores for integration tests. Keep secrets and personal data out of commits and reports.
- Use a feature branch and a pull request. Never push to main. Leave merges and deployments to the owner unless explicitly authorized.
