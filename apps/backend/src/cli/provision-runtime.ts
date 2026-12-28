import { randomBytes } from 'node:crypto';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import { createClient } from '../db/client.js';

/** Call inside the provisioning transaction, using migration-owner credentials. */
export async function provisionRuntimeRole(client: pg.Client, password: string): Promise<void> {
  if (!/^[a-f0-9]{48}$/.test(password)) throw new Error('Invalid generated runtime password format.');
  // pg_authid is shared by every database. Database-local advisory locks cannot
  // serialize ALTER ROLE from different test/application databases. The local
  // Docker migration owner is a superuser; retain this lock until COMMIT/ROLLBACK.
  await client.query('LOCK TABLE pg_catalog.pg_authid IN SHARE ROW EXCLUSIVE MODE');
  const role = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'partsmarket_app'");
  if (!role.rowCount) await client.query('CREATE ROLE partsmarket_app');
  const ownership = await client.query(`SELECT 1 FROM pg_shdepend d
    JOIN pg_roles r ON r.oid = d.refobjid
    WHERE r.rolname = 'partsmarket_app' AND d.refclassid = 'pg_authid'::regclass
      AND d.deptype = 'o' LIMIT 1`);
  if (ownership.rowCount) throw new Error('HTTP role must not own database objects.');
  // Only a generated hexadecimal value is interpolated; it cannot contain SQL syntax.
  await client.query(`ALTER ROLE partsmarket_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
    NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  const memberships = await client.query<{ statement: string }>(`SELECT format('REVOKE %I FROM partsmarket_app', parent.rolname) AS statement
    FROM pg_auth_members m JOIN pg_roles parent ON parent.oid = m.roleid
    JOIN pg_roles child ON child.oid = m.member WHERE child.rolname = 'partsmarket_app'`);
  for (const row of memberships.rows) await client.query(row.statement);
  const database = await client.query<{ statement: string }>(`SELECT format(
    'REVOKE ALL ON DATABASE %I FROM partsmarket_app; REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC; GRANT CONNECT ON DATABASE %I TO partsmarket_app',
    current_database(), current_database(), current_database()) AS statement`);
  await client.query(database.rows[0]!.statement);
  await client.query(`
    REVOKE ALL ON SCHEMA public FROM partsmarket_app;
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM partsmarket_app;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM partsmarket_app;
    REVOKE ALL ON SCHEMA staff FROM partsmarket_app;
    GRANT USAGE ON SCHEMA staff TO partsmarket_app;
    REVOKE ALL ON ALL TABLES IN SCHEMA staff FROM partsmarket_app;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA staff FROM partsmarket_app;
    GRANT SELECT, INSERT, UPDATE ON staff.users, staff.groups, staff.sessions, staff.login_links TO partsmarket_app;
    GRANT SELECT ON staff.permissions TO partsmarket_app;
    GRANT SELECT, INSERT, DELETE ON staff.user_groups, staff.group_permissions TO partsmarket_app;
    GRANT SELECT, INSERT ON staff.audit_events TO partsmarket_app;
    GRANT USAGE ON SEQUENCE staff.audit_events_id_seq TO partsmarket_app;
    GRANT USAGE ON SCHEMA configuration TO partsmarket_app;
    GRANT SELECT, UPDATE (page_size,revision,updated_at,updated_by) ON configuration.storefront TO partsmarket_app;
    GRANT SELECT, UPDATE (uah_per_unit,revision,updated_at,updated_by) ON configuration.exchange_rates TO partsmarket_app;
    REVOKE ALL ON SCHEMA supply FROM partsmarket_app;
    GRANT USAGE ON SCHEMA supply TO partsmarket_app;
    REVOKE ALL ON ALL TABLES IN SCHEMA supply FROM partsmarket_app;
    GRANT SELECT, INSERT, UPDATE ON supply.suppliers, supply.warehouses, supply.sources, supply.profiles, supply.imports, supply.draft_rows TO partsmarket_app;
    GRANT SELECT, INSERT, DELETE ON supply.files TO partsmarket_app;
    GRANT DELETE ON supply.sources TO partsmarket_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON supply.supplier_integrations TO partsmarket_app;
    GRANT SELECT ON supply.source_state, supply.eligible_draft_rows TO partsmarket_app;
    GRANT USAGE ON SEQUENCE supply.warehouse_code_seq TO partsmarket_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON supply.import_rows TO partsmarket_app;
    GRANT SELECT, INSERT, DELETE ON supply.part_links TO partsmarket_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON supply.catalog_jobs, supply.catalog_job_items TO partsmarket_app;
    REVOKE ALL ON SCHEMA catalog FROM partsmarket_app;
    GRANT USAGE ON SCHEMA catalog TO partsmarket_app;
    REVOKE ALL ON ALL TABLES IN SCHEMA catalog FROM partsmarket_app;
    GRANT SELECT, INSERT, UPDATE ON catalog.brands, catalog.parts TO partsmarket_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON catalog.part_numbers TO partsmarket_app;
    DO $$ BEGIN
      IF to_regclass('catalog.part_deferrals') IS NOT NULL THEN
        GRANT SELECT, INSERT, UPDATE ON catalog.part_deferrals TO partsmarket_app;
        GRANT SELECT ON catalog.public_parts TO partsmarket_app;
      END IF;
    END $$;
    REVOKE ALL ON SCHEMA taxonomy FROM partsmarket_app;
    GRANT USAGE ON SCHEMA taxonomy TO partsmarket_app;
    REVOKE ALL ON ALL TABLES IN SCHEMA taxonomy FROM partsmarket_app;
    GRANT SELECT, INSERT, UPDATE ON taxonomy.categories, taxonomy.part_types, taxonomy.part_type_assignments TO partsmarket_app;
    GRANT DELETE ON taxonomy.categories TO partsmarket_app;
    GRANT SELECT, INSERT, UPDATE (category_id) ON taxonomy.category_redirects TO partsmarket_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON taxonomy.part_categories TO partsmarket_app;
    GRANT SELECT, INSERT, DELETE ON taxonomy.type_categories TO partsmarket_app;
    REVOKE ALL ON SCHEMA evidence, content FROM partsmarket_app;
    GRANT USAGE ON SCHEMA evidence, content TO partsmarket_app;
    REVOKE ALL ON ALL TABLES IN SCHEMA evidence, content FROM partsmarket_app;
    GRANT SELECT, INSERT, UPDATE ON evidence.part_sources, content.part_texts, content.part_seo, content.card_translations TO partsmarket_app;
    GRANT SELECT, INSERT, DELETE ON content.text_sources TO partsmarket_app;
    DO $$ BEGIN
      IF to_regclass('content.generated_copies') IS NOT NULL THEN
        GRANT SELECT ON content.active_generated_copies,content.manual_text_states,content.effective_text_states,content.published_copies TO partsmarket_app;
        GRANT SELECT,INSERT,UPDATE ON content.generated_copies,content.generation_jobs TO partsmarket_app;
        GRANT SELECT,INSERT ON content.copy_actions,content.copy_changes TO partsmarket_app;
      END IF;
      IF to_regclass('content.type_templates') IS NOT NULL THEN
        GRANT SELECT,INSERT,UPDATE ON content.type_templates TO partsmarket_app;
        GRANT SELECT,INSERT ON content.type_template_versions TO partsmarket_app;
      END IF;
    END $$;
    GRANT USAGE ON SCHEMA relations TO partsmarket_app;
    GRANT SELECT,INSERT,UPDATE ON relations.claims TO partsmarket_app;
    GRANT SELECT ON relations.checked_claims,relations.replacements TO partsmarket_app;
    DO $$ BEGIN
      IF to_regclass('relations.latest_pending_runs') IS NOT NULL THEN
        GRANT SELECT ON relations.latest_pending_runs TO partsmarket_app;
      END IF;
      IF to_regclass('relations.jobs') IS NOT NULL THEN
        GRANT SELECT ON relations.resolved_claims,relations.active_claims TO partsmarket_app;
        GRANT SELECT,INSERT,UPDATE ON relations.jobs,relations.match_jobs TO partsmarket_app;
        GRANT SELECT,INSERT ON relations.actions,relations.changes TO partsmarket_app;
      END IF;
    END $$;
    GRANT USAGE ON SCHEMA fitment,vehicles TO partsmarket_app;
    GRANT SELECT,INSERT ON vehicles.makes,vehicles.make_names,vehicles.models,vehicles.model_names,vehicles.cars TO partsmarket_app;
    GRANT SELECT,INSERT,UPDATE ON vehicles.pages TO partsmarket_app;
    GRANT SELECT,INSERT,DELETE ON fitment.part_links TO partsmarket_app;
    GRANT SELECT ON vehicles.directory,fitment.active_links TO partsmarket_app;
    GRANT SELECT,INSERT,UPDATE ON fitment.claims TO partsmarket_app;
    GRANT SELECT ON fitment.current_claims,fitment.checked_claims,fitment.review_claims TO partsmarket_app;
    GRANT USAGE ON SCHEMA media TO partsmarket_app;
    GRANT SELECT, INSERT ON media.assembly_groups, media.diagrams, media.positions, media.files TO partsmarket_app;
    GRANT SELECT, INSERT, UPDATE ON media.items, media.galleries, media.source_visibility TO partsmarket_app;
    GRANT SELECT ON media.checked_items, media.gallery_items, media.pending_locations TO partsmarket_app;
    GRANT USAGE ON SCHEMA specs TO partsmarket_app;
    GRANT SELECT, INSERT ON specs.parameters TO partsmarket_app;
    GRANT SELECT, INSERT, DELETE ON specs.type_parameters TO partsmarket_app;
    GRANT SELECT, INSERT, UPDATE ON specs.part_values TO partsmarket_app;
    GRANT SELECT, INSERT, DELETE ON specs.value_sources TO partsmarket_app;
    GRANT SELECT ON specs.checked_values TO partsmarket_app;
    DO $$ BEGIN
      IF to_regclass('taxonomy.published_categories') IS NOT NULL THEN
        GRANT SELECT ON taxonomy.published_categories TO partsmarket_app;
      END IF;
      IF to_regclass('taxonomy.rubric_draft_nodes') IS NOT NULL THEN
        GRANT SELECT,UPDATE ON taxonomy.rubric_draft_nodes TO partsmarket_app;
      END IF;
      IF to_regclass('taxonomy.rubric_updates') IS NOT NULL THEN
        GRANT SELECT,INSERT,UPDATE ON taxonomy.rubric_updates,taxonomy.rubric_draft_nodes TO partsmarket_app;
      END IF;
      IF to_regclass('taxonomy.snapshot_inherited_sections') IS NOT NULL THEN
        GRANT SELECT,INSERT ON taxonomy.snapshot_inherited_sections TO partsmarket_app;
        GRANT SELECT ON taxonomy.snapshot_observations,taxonomy.snapshot_effective_sections TO partsmarket_app;
      END IF;
      IF to_regclass('taxonomy.snapshot_sources') IS NOT NULL THEN
        GRANT SELECT,INSERT,UPDATE ON taxonomy.snapshot_sources,taxonomy.snapshots,taxonomy.snapshot_sections TO partsmarket_app;
        GRANT SELECT,INSERT,DELETE ON taxonomy.type_category_rules TO partsmarket_app;
      END IF;
      IF to_regclass('taxonomy.deleted_snapshot_api_usage') IS NOT NULL THEN
        GRANT DELETE ON taxonomy.snapshot_sources,taxonomy.snapshots,taxonomy.snapshot_sections,taxonomy.snapshot_inherited_sections TO partsmarket_app;
        GRANT SELECT,INSERT,UPDATE ON taxonomy.deleted_snapshot_api_usage TO partsmarket_app;
      END IF;
      IF to_regclass('taxonomy.jobs') IS NOT NULL THEN
        GRANT SELECT,INSERT ON taxonomy.type_aliases TO partsmarket_app;
        GRANT SELECT,INSERT,UPDATE ON taxonomy.jobs TO partsmarket_app;
        GRANT SELECT,INSERT ON taxonomy.actions,taxonomy.changes TO partsmarket_app;
      END IF;
      IF to_regclass('fitment.jobs') IS NOT NULL THEN
        GRANT SELECT,INSERT,UPDATE ON fitment.jobs TO partsmarket_app;
        GRANT SELECT,INSERT ON fitment.actions,fitment.changes TO partsmarket_app;
      END IF;
      IF to_regclass('specs.value_versions') IS NOT NULL THEN
        GRANT SELECT ON specs.value_versions, specs.version_sources, evidence.source_versions TO partsmarket_app;
      END IF;
      IF to_regclass('specs.actions') IS NOT NULL THEN
        GRANT SELECT, INSERT ON specs.actions, specs.action_items TO partsmarket_app;
      END IF;
      IF to_regclass('specs.jobs') IS NOT NULL THEN
        GRANT SELECT,INSERT,UPDATE ON specs.jobs TO partsmarket_app;
      END IF;
      IF to_regclass('specs.parameter_aliases') IS NOT NULL THEN
        GRANT UPDATE (name,kind,unit,options,common,sort_order,merged_into,revision) ON specs.parameters TO partsmarket_app;
        GRANT UPDATE (sort_order) ON specs.type_parameters TO partsmarket_app;
        GRANT SELECT,INSERT,UPDATE,DELETE ON specs.parameter_aliases TO partsmarket_app;
        GRANT SELECT,INSERT ON specs.parameter_merges,specs.parameter_merge_items TO partsmarket_app;
        GRANT SELECT ON specs.active_parameters,specs.all_checked_values TO partsmarket_app;
      END IF;
      IF to_regclass('specs.deleted_parameter_names') IS NOT NULL THEN
        GRANT UPDATE (deleted_at,deleted_by) ON specs.parameters TO partsmarket_app;
        GRANT SELECT ON specs.deleted_parameter_names,specs.deleted_type_terms TO partsmarket_app;
      END IF;
      IF to_regclass('specs.proposal_ignores') IS NOT NULL THEN
        GRANT SELECT,INSERT ON specs.proposal_ignores,specs.proposal_value_mappings TO partsmarket_app;
        GRANT UPDATE(revoked_at,revoked_by) ON specs.proposal_ignores,specs.proposal_value_mappings TO partsmarket_app;
      END IF;
      IF to_regclass('specs.type_terms') IS NOT NULL THEN
        GRANT SELECT, INSERT ON specs.type_terms TO partsmarket_app;
        GRANT SELECT ON specs.current_terms TO partsmarket_app;
      END IF;
    END $$;
    GRANT USAGE ON SCHEMA enrichment TO partsmarket_app;
    GRANT SELECT ON taxonomy.pending TO partsmarket_app;
    GRANT SELECT ON enrichment.progress TO partsmarket_app;
    GRANT SELECT, UPDATE ON enrichment.settings TO partsmarket_app;
    GRANT SELECT, INSERT, UPDATE ON enrichment.runs TO partsmarket_app;
  `);
}

async function main(): Promise<void> {
  const envUrl = new URL('../../../../.env', import.meta.url);
  const tempUrl = new URL(`../../../../.env.runtime-${randomBytes(8).toString('hex')}`, import.meta.url);
  const client = createClient();
  try {
    await client.connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(742001, 3)');
    const original = await readFile(envUrl, 'utf8');
    const existingUser = original.match(/^APP_DB_USER=(.*)$/m)?.[1];
    const existingPassword = original.match(/^APP_DB_PASSWORD=(.*)$/m)?.[1];
    if (existingUser && existingUser !== 'partsmarket_app') {
      throw new Error('APP_DB_USER должен быть partsmarket_app. Настройки оставлены без изменений.');
    }
    if (existingPassword && !/^[a-f0-9]{48}$/.test(existingPassword)) {
      throw new Error('APP_DB_PASSWORD уже задан в другом формате. Настройки оставлены без изменений.');
    }
    const password = existingPassword || randomBytes(24).toString('hex');
    await provisionRuntimeRole(client, password);
    let updated = original;
    for (const [key, value] of [['APP_DB_USER', 'partsmarket_app'], ['APP_DB_PASSWORD', password]]) {
      const pattern = new RegExp(`^${key}=.*$`, 'm');
      if (pattern.test(updated)) updated = updated.replace(pattern, `${key}=${value}`);
      else updated += `${updated.endsWith('\n') ? '' : '\n'}${key}=${value}\n`;
    }
    await writeFile(tempUrl, updated, { flag: 'wx', mode: 0o600 });
    // Persist credentials before committing; a failed commit is safely repairable by rerunning.
    await rename(tempUrl, envUrl);
    await client.query('COMMIT');
    console.log('Пользователь HTTP-сервиса настроен. Приватный .env обновлён; остальные настройки сохранены.');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await unlink(tempUrl).catch(() => undefined);
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Настройка HTTP-пользователя БД не выполнена. Проверьте подключение, миграции и параметры APP_DB_USER/APP_DB_PASSWORD.');
    process.exitCode = 1;
  });
}
