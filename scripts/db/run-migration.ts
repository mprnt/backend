import fs from 'fs';
import path from 'path';
import env from '../../src/config/environment';
import { db } from '../../src/config/database';

/**
 * Runs one SQL migration from migrations/.
 *
 *   npm run migrate:sql -- 014_super_admin_ops.sql
 *   DATABASE_URL="postgresql://…" npm run migrate:sql -- 014_super_admin_ops.sql --yes
 *   npm run migrate:sql -- --all          every numbered .sql file, in order (new local DB)
 *
 * The target database comes from DATABASE_URL, which .env supplies when it is
 * not set in the shell. That default once sent a production migration to a
 * developer's local database: it printed "✓ Migration completed", production
 * was untouched, and the deploy that relied on it broke.
 *
 * So the script now says exactly which database it is about to change, and
 * refuses anything that is not local unless `--yes` confirms it was intended.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function describeTarget(): { host: string; label: string } {
  if (env.database.url) {
    try {
      const u = new URL(env.database.url);
      return {
        host: u.hostname,
        label: `${u.hostname}:${u.port || '5432'}${u.pathname} (user ${decodeURIComponent(u.username) || '?'})`,
      };
    } catch {
      return { host: 'unparseable DATABASE_URL', label: 'unparseable DATABASE_URL' };
    }
  }
  return {
    host: env.database.host,
    label: `${env.database.host}:${env.database.port}/${env.database.name} (user ${env.database.user})`,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const confirmed = args.includes('--yes');
  const runAll = args.includes('--all');
  const migrationsDir = path.join(__dirname, '..', '..', 'migrations');
  const requested = args.find((a) => !a.startsWith('--'));

  if (!runAll && !requested) {
    console.error('Usage: npm run migrate:sql -- <migration-file> [--yes]');
    console.error('       npm run migrate:sql -- --all [--yes]');
    console.error('Example: npm run migrate:sql -- 014_super_admin_ops.sql');
    process.exit(1);
  }

  // --all applies every numbered SQL file in order. It exists to build a NEW
  // database; most files are safe to repeat, but not all (009 creates a trigger
  // without IF NOT EXISTS), so never use it to "catch up" a database that has
  // already been migrated.
  const migrationFiles = runAll
    ? fs
        .readdirSync(migrationsDir)
        .filter((f) => /^\d{3}_.+\.sql$/.test(f))
        .sort()
    : [requested as string];

  for (const file of migrationFiles) {
    if (!fs.existsSync(path.join(migrationsDir, file))) {
      console.error(`✗ No such migration: migrations/${file}`);
      process.exit(1);
    }
  }

  const target = describeTarget();
  const local = LOCAL_HOSTS.has(target.host);

  console.log(`Target database: ${target.label}${local ? '  [local]' : '  [REMOTE]'}`);

  if (!local && !confirmed) {
    console.error(
      '\n✗ Refusing to migrate a remote database without confirmation.\n' +
        '  Check the target above, then re-run with --yes.'
    );
    process.exit(1);
  }

  for (const migrationFile of migrationFiles) {
    try {
      const sql = fs.readFileSync(path.join(migrationsDir, migrationFile), 'utf-8');
      console.log(`Running migration: ${migrationFile}`);
      await db.query(sql);
      console.log(`✓ Migration completed: ${migrationFile} on ${target.label}`);
    } catch (error) {
      console.error(`✗ Migration failed: ${migrationFile}`);
      console.error(error);
      process.exit(1);
    }
  }

  process.exit(0);
}

void main();
