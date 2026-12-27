# Moving the local Compose database from PostgreSQL 16 to 19

Fresh installations can start the stack normally. PostgreSQL 19 places its
cluster under a [versioned directory](https://github.com/docker-library/docs/blob/master/postgres/README.md#pgdata)
inside the new `pgdata19` volume. Compose leaves the original `pgdata`
volume alone. The two clusters start with independent data.

## Preserve an existing lab

Keep the same Compose project name throughout. Stop other writers first.
With the old Compose file, stop the API, export the lab database to a new
private directory outside the checkout and inspect the dump.

```sh
backup=$(mktemp -d "$HOME/lab-backup.XXXXXXXX")
cp docker-compose.yml "$backup/compose-16.yml"
docker compose stop backend-lab
docker compose up -d --wait postgres
docker compose exec -T postgres pg_dump -U lab_user -Fc mastery_db > "$backup/mastery.dump"
docker compose exec -T postgres pg_restore --list < "$backup/mastery.dump"
```

If you already updated, recover the old Compose file from the revision you
used. Run the old commands from the same checkout with
`docker compose --project-directory "$PWD" -f "$backup/compose-16.yml"`.
Check that the expected tables and data are present before continuing.
Avoid `down -v` throughout the upgrade.

With the new Compose file, start only PostgreSQL. Restore into the **empty**
database before starting the API so migrations cannot race the restore.

```sh
docker compose up -d --wait postgres
docker compose exec -T postgres pg_restore -U lab_user -d mastery_db --single-transaction --no-owner < "$backup/mastery.dump"
docker compose exec -T postgres psql -U lab_user -d mastery_db -c '\dt'
```

If any command fails, stop and investigate. Verify your important row counts,
then start the remaining services with `docker compose up -d --build` and check
`http://localhost:4000/api/v1/ready`. Keep the backup and both volumes.

## Roll back

Stop writers and the new API and database with `docker compose stop backend-lab postgres`.
Save any changes made on 19 separately. The old cluster contains only data from
before the switch. Restore the old application revision and Compose file and
run `docker compose up -d --build` in the same project. Verify the original rows
before resuming writes. Never point PostgreSQL 16 at the 19 data directory.
