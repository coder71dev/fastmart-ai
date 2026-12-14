// fix-workflow-sharing.mjs — reassign a workflow to the n8n owner's personal
// project when sync.mjs reports:
//   404 "You do not have permission to update this workflow. Ask the owner to share it with you."
//
// n8n tracks workflow ownership in shared_workflow. A workflow can end up shared
// to a different project/user (or with no row at all), which makes the global
// owner unable to PATCH/activate it even though the workflow still appears in
// lists and runs.
//
//   node dev/fix-workflow-sharing.mjs --names specialist-cart --dry-run
//   node dev/fix-workflow-sharing.mjs --names specialist-cart,tool-search-products,tool-read-cart
//
// Updates the existing share in place (or inserts one if none exists). It does
// NOT delete rows: deleting the last share can trip n8n's referential checks.
// Use it only for internal workflows (agent tools / specialists).
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const CONTAINER = opt('--container', process.env.PG_CONTAINER || 'fastmart-n8n-postgres');
const USER = opt('--user', process.env.PG_USER || 'n8n');
// Workflows live in the n8n APP database, not necessarily the AI/catalog DB.
function n8nDb() {
  if (process.env.N8N_DB) return process.env.N8N_DB;
  try {
    const r = spawnSync('docker', ['exec', 'fastmart-n8n', 'printenv', 'DB_POSTGRESDB_DATABASE'], { encoding: 'utf8' });
    const v = (r.stdout || '').trim();
    if (r.status === 0 && v) return v;
  } catch (e) {}
  return 'fastmart_n8n';
}
const DB = opt('--db', n8nDb());
const NAMES = opt('--names', 'specialist-cart').split(',').map((s) => s.trim()).filter(Boolean);
const DRY = flag('--dry-run');
const RECREATE = flag('--recreate');

function psql(sql) {
  const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', USER, '-d', DB, '-t', '-A', '-F', '\t', '-v', 'ON_ERROR_STOP=1', '-c', sql], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'psql failed').trim());
  return (r.stdout || '').trim();
}
const q = (s) => "'" + String(s == null ? '' : s).replace(/'/g, "''") + "'";

try {
  if (!NAMES.length) throw new Error('no workflow names given');
  const owner = opt('--owner', psql(`SELECT id FROM "user" WHERE "roleSlug"='global:owner' LIMIT 1;`));
  if (!owner) throw new Error('could not find the n8n global owner');
  const ownerProject = psql(`SELECT p.id FROM project p JOIN project_relation pr ON pr."projectId"=p.id WHERE pr."userId"=${q(owner)} AND p.type='personal' LIMIT 1;`);
  if (!ownerProject) throw new Error('owner has no personal project; inspect the project/project_relation tables');
  const ownerRelation = psql(`SELECT coalesce(role,'') FROM project_relation WHERE "projectId"=${q(ownerProject)} AND "userId"=${q(owner)} LIMIT 1;`);
  console.log(`db=${DB} owner=${owner} personalProject=${ownerProject} relationRole=${ownerRelation || '(none)'}${DRY ? ' (dry run)' : ''}`);
  if (ownerRelation && ownerRelation !== 'project:personalOwner') {
    console.log(`  owner project relation is "${ownerRelation}", expected "project:personalOwner"`);
    if (!DRY) {
      psql(`UPDATE project_relation SET role='project:personalOwner' WHERE "projectId"=${q(ownerProject)} AND "userId"=${q(owner)};`);
      console.log('  updated owner project relation to project:personalOwner');
    }
  }

  const columns = psql(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='shared_workflow';`)
    .split(/\r?\n/).filter(Boolean);
  const hasCreated = columns.includes('createdAt');
  const hasUpdated = columns.includes('updatedAt');

  for (const name of NAMES) {
    if (RECREATE) {
      // Rename the corrupt workflow out of the way; sync.mjs will create a
      // fresh one (ALLOW_NEW_WORKFLOW=1) with new version rows and rebuild
      // every reference to its new id.
      //
      // EXACTLY ONE row, never "all rows with this name". An earlier version
      // of this script had no id filter: with duplicate names (which repeated
      // self-heals produce) it renamed every live row at once, leaving no
      // workflow called e.g. "agent-chat (prod webhook)" and sending sync.mjs
      // down the first-run/create path. Verified live 2026-12-14.
      const ids = psql(`SELECT id FROM workflow_entity WHERE name = ${q(name)}
        ORDER BY active DESC, "updatedAt" DESC, "createdAt" DESC;`).split(/\r?\n/).filter(Boolean);
      if (!ids.length) { console.log(`\n${name}: NOT FOUND`); continue; }
      if (ids.length > 1) {
        console.log(`\n${name}: ${ids.length} rows — renaming only ${ids[0]}.`);
        console.log('  run: node dev/repair-n8n-state.mjs --apply   to collapse the duplicates');
      }
      const id = ids[0];
      if (DRY) {
        console.log(`  would rename ${id} -> ${name} (orphaned <date>)`);
        continue;
      }
      const renamed = psql(`UPDATE workflow_entity
        SET name = name || ' (orphaned ' || to_char(now(),'YYYY-MM-DD') || ')'
        WHERE id = ${q(id)} RETURNING id, name;`);
      console.log(`\n${name}: ${renamed ? 'renamed -> ' + renamed.split('\t')[1] + ' (' + renamed.split('\t')[0] + ')' : 'NOT RENAMED'}`);
      continue;
    }

    const rows = psql(`
      SELECT w.id, w.name, coalesce(sw."projectId",''), coalesce(p.name,''), coalesce(p.type,''), coalesce(sw.role,'')
      FROM workflow_entity w
      LEFT JOIN shared_workflow sw ON sw."workflowId" = w.id
      LEFT JOIN project p ON p.id = sw."projectId"
      WHERE w.name = ${q(name)};`).split(/\r?\n/).filter(Boolean);
    if (!rows.length) { console.log(`\n${name}: NOT FOUND`); continue; }

    const [id, wname] = rows[0].split('\t');
    console.log(`\n${wname} (${id})`);
    for (const row of rows) {
      const [, , pid, pname, ptype, role] = row.split('\t');
      console.log(`  before: project=${pid || '(none)'} ${pname || ''} type=${ptype || '-'} role=${role || '-'}`);
    }
    if (DRY) continue;

    // UPDATE-only: deleting the last shared_workflow row can trip n8n's
    // referential/trigger checks (seen live: FK says workflow_entity row is
    // missing until the transaction rolls back). Never delete shares here.
    const existing = psql(`SELECT coalesce("projectId",''), coalesce(role,'') FROM shared_workflow WHERE "workflowId"=${q(id)};`)
      .split(/\r?\n/).filter(Boolean);
    const ownerRow = existing.some((r) => r.split('\t')[0] === ownerProject);

    if (ownerRow) {
      psql(`UPDATE shared_workflow SET role='workflow:owner'${hasUpdated ? ', "updatedAt"=now()' : ''} WHERE "workflowId"=${q(id)} AND "projectId"=${q(ownerProject)};`);
    } else if (existing.length) {
      const [oldProject] = existing[0].split('\t');
      psql(`UPDATE shared_workflow SET "projectId"=${q(ownerProject)}, role='workflow:owner'${hasUpdated ? ', "updatedAt"=now()' : ''} WHERE "workflowId"=${q(id)} AND "projectId"=${q(oldProject)};`);
    } else {
      const cols = ['"workflowId"', '"projectId"', 'role'];
      const vals = [q(id), q(ownerProject), q('workflow:owner')];
      if (hasCreated) { cols.push('"createdAt"'); vals.push('now()'); }
      if (hasUpdated) { cols.push('"updatedAt"'); vals.push('now()'); }
      psql(`INSERT INTO shared_workflow (${cols.join(',')}) VALUES (${vals.join(',')});`);
    }

    const after = psql(`SELECT coalesce(sw."projectId",''), coalesce(p.name,''), coalesce(p.type,''), coalesce(sw.role,'') FROM shared_workflow sw LEFT JOIN project p ON p.id=sw."projectId" WHERE sw."workflowId"=${q(id)};`)
      .split(/\r?\n/).filter(Boolean)[0] || '';
    const [pid, pname, ptype, role] = after.split('\t');
    console.log(`  after:  project=${pid} ${pname} type=${ptype} role=${role}`);
  }

  if (!DRY) console.log(RECREATE
    ? '\nDone. Re-run: node dev/sync.mjs — it will create fresh workflows and rebuild references.'
    : '\nDone. Re-run: node dev/sync.mjs');
} catch (e) {
  console.error('ERR', e.message);
  process.exit(1);
}
