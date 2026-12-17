// repair-n8n-state.mjs — repair the n8n workflow/share tables so deploy can
// run again. Read-only by default; --apply writes the fixes.
//
// Why this exists (2026-12-14 incident): repeated self-heal/recreate cycles
// left the DB in a state where
//   - several workflows share one name, several of them active, each holding a
//     webhook path -> which row answers a webhook is a coin flip, and the row
//     that wins can have a dangling activeVersionId ("Published version not
//     found for workflow with id ..." on every request)
//   - shared_workflow / project_relation rows point at workflows/projects that
//     no longer exist -> POST /workflows then fails with
//     "insert or update on table \"shared_workflow\" violates foreign key
//     constraint ...", which aborts sync.mjs half-deployed.
//
// It does NOT touch workflows' contents, credentials, Data Tables or any
// staff-owned row. It only removes duplicate/orphan RELATION rows, and
// archives duplicate workflow ROWS so exactly one canonical row per name is
// left for deploy.mjs to patch and activate.
//
// Usage (on the n8n host):
//   node dev/repair-n8n-state.mjs            # report only
//   node dev/repair-n8n-state.mjs --apply    # clean up
//   node dev/sync.mjs                        # then redeploy (publishes versions)
import { spawnSync } from 'node:child_process';

const APPLY = process.argv.includes('--apply');
const CONTAINER = process.env.PG_CONTAINER || 'fastmart-n8n-postgres';
const USER = process.env.PG_USER || 'n8n';

function n8nDb() {
  if (process.env.N8N_DB) return process.env.N8N_DB;
  try {
    const r = spawnSync('docker', ['exec', 'fastmart-n8n', 'printenv', 'DB_POSTGRESDB_DATABASE'], { encoding: 'utf8' });
    const v = (r.stdout || '').trim();
    if (r.status === 0 && v) return v;
  } catch (e) {}
  return 'fastmart_n8n';
}
const DB = n8nDb();

function psql(sql) {
  const r = spawnSync(
    'docker',
    ['exec', '-i', CONTAINER, 'psql', '-U', USER, '-d', DB, '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-F', '\t'],
    { encoding: 'utf8', input: sql },
  );
  if (r.status !== 0) {
    const err = (r.stderr || r.stdout || '').trim();
    if (/No such container|is not running|Cannot connect to the Docker daemon/i.test(err)) {
      throw new Error(`cannot reach Postgres via container "${CONTAINER}" — run this on the n8n host.\n  ${err}`);
    }
    throw new Error(err || 'psql failed');
  }
  return (r.stdout || '').trim();
}
const q = (s) => "'" + String(s == null ? '' : s).replace(/'/g, "''") + "'";
const rowsOf = (text) => text.split(/\r?\n/).filter(Boolean).map((l) => l.split('\t'));
const n = (sql) => Number(psql(sql) || 0);

function hasColumn(table, column) {
  return psql(
    `SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name=${q(table)} AND column_name=${q(column)} LIMIT 1;`,
  ) === '1';
}
function hasTable(table) {
  return psql(
    `SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=${q(table)} LIMIT 1;`,
  ) === '1';
}

try {
  console.log(`db=${DB} container=${CONTAINER}${APPLY ? '' : ' (dry run — pass --apply to write)'}`);

  const HAS_SHARES = hasTable('shared_workflow');
  const HAS_RELATIONS = hasTable('project_relation');
  const HAS_WEBHOOKS = hasTable('webhook_entity');
  // n8n 3.x serves a webhook from the workflow's PUBLISHED version, stored as
  // workflow_history."versionId" = workflow_entity."activeVersionId".
  const HAS_HISTORY = hasTable('workflow_history')
    && hasColumn('workflow_history', 'versionId')
    && hasColumn('workflow_history', 'workflowId');
  const hasArchived = hasColumn('workflow_entity', 'isArchived');
  // Set on duplicate/orphan rows so they also leave n8n's archived list path,
  // not just active=false. Older n8n schemas have no isArchived column.
  const archive = hasArchived ? ', "isArchived" = true' : '';
  console.log(`tables: shared_workflow=${HAS_SHARES} project_relation=${HAS_RELATIONS} webhook_entity=${HAS_WEBHOOKS} isArchived=${hasArchived}`);

  // ---- what is wrong ---------------------------------------------------------
  const orphanShares = !HAS_SHARES ? 0 : n(`SELECT count(*) FROM shared_workflow sw
    WHERE NOT EXISTS (SELECT 1 FROM workflow_entity w WHERE w.id = sw."workflowId")
       OR NOT EXISTS (SELECT 1 FROM project p WHERE p.id = sw."projectId");`);
  const dupShares = !HAS_SHARES ? 0 : n(`SELECT count(*) FROM (
      SELECT "workflowId","projectId" FROM shared_workflow GROUP BY 1,2 HAVING count(*)>1) d;`);
  const orphanRelations = !HAS_RELATIONS ? 0 : n(`SELECT count(*) FROM project_relation pr
    WHERE NOT EXISTS (SELECT 1 FROM project p WHERE p.id = pr."projectId")
       OR NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = pr."userId");`);
  const orphanWebhooks = !HAS_WEBHOOKS ? 0 : n(`SELECT count(*) FROM webhook_entity we
    WHERE NOT EXISTS (SELECT 1 FROM workflow_entity w WHERE w.id = we."workflowId");`);
  const dupNames = rowsOf(psql(`SELECT name, count(*) FROM workflow_entity
    GROUP BY name HAVING count(*)>1 ORDER BY 2 DESC, 1;`));
  // Active rows whose published version no longer exists: every webhook call
  // 404s "Published version not found for workflow with id ..." until the
  // workflow is activated again. This is data, not code — it can appear
  // without any deploy (process restart/registry rebuild, history cleanup).
  const dangling = !HAS_HISTORY ? [] : rowsOf(psql(`SELECT w.id, w.name, coalesce(w."activeVersionId",'')
    FROM workflow_entity w
    WHERE w.active = true AND (w."activeVersionId" IS NULL OR NOT EXISTS (
      SELECT 1 FROM workflow_history h
      WHERE h."workflowId" = w.id AND h."versionId" = w."activeVersionId"))
    ORDER BY w.name;`));

  console.log(`\nshared_workflow: ${orphanShares} orphan row(s), ${dupShares} duplicated key(s)`);
  console.log(`project_relation: ${orphanRelations} orphan row(s)`);
  console.log(`webhook_entity:   ${orphanWebhooks} orphan row(s)`);
  console.log(`duplicate workflow names: ${dupNames.length}`);
  console.log(`dangling published versions: ${dangling.length}`);
  for (const [id, name, av] of dangling) console.log(`  ${id}  ${name}  activeVersionId=${av || '(null)'}`);

  for (const [name, count] of dupNames) {
    console.log(`\n"${name}" — ${count} rows:`);
    for (const [id, active, created, updated] of rowsOf(psql(
      `SELECT id, active, "createdAt", "updatedAt" FROM workflow_entity WHERE name = ${q(name)}
       ORDER BY active DESC, "updatedAt" DESC, "createdAt" DESC;`))) {
      console.log(`  ${id}  active=${active}  created=${created}  updated=${updated}`);
    }
  }

  if (!APPLY) {
    console.log('\nNothing changed. Re-run with --apply to repair, then: node dev/sync.mjs');
    process.exit(0);
  }

  // ---- repair ---------------------------------------------------------------
  console.log('\n-- applying --');
  const step = (label, sql) => {
    try { console.log(`  ${label}: ${psql(sql) || 'ok'}`); }
    catch (e) { console.log(`  ${label}: FAILED ${e.message}`); }
  };

  // 1. relation rows pointing at workflows/projects/users that do not exist.
  //    These are what make the next workflow CREATE fail its FK check.
  if (HAS_SHARES) {
    step('shared_workflow orphans', `DELETE FROM shared_workflow sw
      WHERE NOT EXISTS (SELECT 1 FROM workflow_entity w WHERE w.id = sw."workflowId")
         OR NOT EXISTS (SELECT 1 FROM project p WHERE p.id = sw."projectId");`);
    // Keep ONE share per (workflow, project), preferring role=workflow:owner —
    // that role is what lets the owner patch/activate the workflow.
    step('shared_workflow duplicates', `DELETE FROM shared_workflow a USING shared_workflow b
      WHERE a."workflowId" = b."workflowId" AND a."projectId" = b."projectId"
        AND (CASE WHEN a.role = 'workflow:owner' THEN 0 ELSE 1 END, a.ctid)
          > (CASE WHEN b.role = 'workflow:owner' THEN 0 ELSE 1 END, b.ctid);`);
  }
  if (HAS_RELATIONS) {
    step('project_relation orphans', `DELETE FROM project_relation pr
      WHERE NOT EXISTS (SELECT 1 FROM project p WHERE p.id = pr."projectId")
         OR NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = pr."userId");`);
  }
  if (HAS_WEBHOOKS) {
    step('webhook_entity orphans', `DELETE FROM webhook_entity we
      WHERE NOT EXISTS (SELECT 1 FROM workflow_entity w WHERE w.id = we."workflowId");`);
  }

  // 2. one canonical row per name. Keep active+newest; archive the rest under a
  //    distinct orphaned name so deploy.mjs's name lookup finds exactly one.
  for (const [name] of dupNames) {
    const rows = rowsOf(psql(`SELECT id FROM workflow_entity WHERE name = ${q(name)}
      ORDER BY active DESC, "updatedAt" DESC, "createdAt" DESC;`));
    for (const [id] of rows.slice(1)) {
      try {
        if (HAS_WEBHOOKS) psql(`DELETE FROM webhook_entity WHERE "workflowId" = ${q(id)};`);
        psql(`UPDATE workflow_entity SET active = false${archive} WHERE id = ${q(id)};`);
        const renamed = psql(`UPDATE workflow_entity
          SET name = name || ' (orphaned ' || to_char(now(),'YYYY-MM-DD') || ' ' || left(id, 8) || ')'
          WHERE id = ${q(id)} RETURNING name;`);
        console.log(`  archived duplicate ${id} -> ${renamed || '(renamed)'}`);
      } catch (e) {
        console.log(`  archive ${id}: FAILED ${e.message}`);
      }
    }
  }

  // 3. already-renamed orphan rows must not stay active — each one can hold a
  //    webhook path (triggerCount > 0) and steal it back from the live row on
  //    the next restart.
  const liveOrphans = rowsOf(psql(`SELECT id FROM workflow_entity
    WHERE name LIKE '% (orphaned %' AND active = true;`));
  for (const [id] of liveOrphans) {
    try {
      if (HAS_WEBHOOKS) psql(`DELETE FROM webhook_entity WHERE "workflowId" = ${q(id)};`);
      psql(`UPDATE workflow_entity SET active = false${archive} WHERE id = ${q(id)};`);
    } catch (e) {
      console.log(`  deactivate orphan ${id}: FAILED ${e.message}`);
    }
  }
  console.log(`  deactivated ${liveOrphans.length} orphaned row(s) so they stop holding webhook paths`);

  console.log('\nDone. Now run: STORE_BASE_URL=https://admin.perfectobd.com node dev/sync.mjs');
  console.log('sync.mjs patches each remaining row and ACTIVATES it, which writes the published version n8n serves.');
} catch (e) {
  console.error('ERR', e.message);
  process.exit(1);
}
