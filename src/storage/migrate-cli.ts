import { migrate } from './migrate.js';
import { readStorageSettings } from './settings.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('Set DATABASE_URL to the database to migrate.');
  process.exitCode = 1;
} else {
  try {
    const ran = await migrate(databaseUrl, readStorageSettings().settings.postgres);
    console.log(ran.length ? ran.map(({ version, name }) => `Applied migration ${version} (${name})`).join('\n') : 'The schema is up to date.');
  } catch (error) {
    console.error(`Migration failed, nothing was changed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
