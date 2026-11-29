/**
 * Closes gaps in the roles / branches schema (20261128100001..10). Schema only, no data.
 *
 * 1. invites and company_members accept the neutral role 'member': a person whose rights come from
 *    member_roles. New invites default to it, so they no longer grant 'staff' by accident.
 *    NOTE: do not start writing 'member' until getEnabledPagesForRole() returns no pages for unknown roles.
 * 2. invite_roles: carries company_id, so the invite, the role and the branch must belong to one company;
 *    the same role cannot be added twice.
 * 3. connector_jobs: the branch must belong to the job's company.
 * 4. Delete rules: removing a user or a company is not blocked by the new tables.
 *
 * The company-scoped links to roles and branches are checked at COMMIT (DEFERRABLE INITIALLY DEFERRED).
 * Without that, deleting a company fails halfway through its own cascade. A role or branch that is still
 * in use still cannot be deleted; the error just appears when the transaction commits.
 */

const SCHEMA = "app_test";
const OLD_ROLES = "'admin','accountant','staff'";
const NEW_ROLES = "'admin','accountant','staff','member'";

// Replaces one foreign key, keeping the column(s) and changing the delete rule.
const replaceForeign = (knex, table, name, columns, target, onDelete) =>
  knex.raw(`
    ALTER TABLE ${SCHEMA}.${table}
      DROP CONSTRAINT IF EXISTS ${name},
      ADD CONSTRAINT ${name} FOREIGN KEY (${columns}) REFERENCES ${SCHEMA}.${target}
      ${onDelete ? `ON DELETE ${onDelete}` : ""}
  `);

const setRoleCheck = (knex, table, roles) =>
  knex.raw(`
    ALTER TABLE ${SCHEMA}.${table}
      DROP CONSTRAINT IF EXISTS ${table}_role_check,
      ADD CONSTRAINT ${table}_role_check CHECK (role::text = ANY (ARRAY[${roles}]::text[]))
  `);

const DEFERRED = "DEFERRABLE INITIALLY DEFERRED";

const deleteRules = (knex, rules) =>
  rules.reduce((p, r) => p.then(() => replaceForeign(knex, ...r)), Promise.resolve());

export async function up(knex) {
  // 1. neutral role
  await setRoleCheck(knex, "invites", NEW_ROLES);
  await setRoleCheck(knex, "company_members", NEW_ROLES);
  await knex.raw(`ALTER TABLE ${SCHEMA}.invites ALTER COLUMN role SET DEFAULT 'member'`);

  // 2. invite_roles
  await knex.raw(`ALTER TABLE ${SCHEMA}.invites ADD CONSTRAINT invites_company_id_id_unique UNIQUE (company_id, id)`);
  await knex.raw(`ALTER TABLE ${SCHEMA}.invite_roles ADD COLUMN company_id integer`);
  // Any rows already there take the role's company; an invite without that company then fails the key below.
  await knex.raw(`
    UPDATE ${SCHEMA}.invite_roles ir SET company_id = r.company_id
    FROM ${SCHEMA}.roles r WHERE r.id = ir.role_id
  `);
  await knex.raw(`ALTER TABLE ${SCHEMA}.invite_roles ALTER COLUMN company_id SET NOT NULL`);
  await knex.raw(`
    ALTER TABLE ${SCHEMA}.invite_roles
      ADD CONSTRAINT invite_roles_company_invite_foreign FOREIGN KEY (company_id, invite_id)
        REFERENCES ${SCHEMA}.invites (company_id, id) ON DELETE CASCADE,
      ADD CONSTRAINT invite_roles_company_role_foreign FOREIGN KEY (company_id, role_id)
        REFERENCES ${SCHEMA}.roles (company_id, id) ${DEFERRED},
      ADD CONSTRAINT invite_roles_company_branch_foreign FOREIGN KEY (company_id, branch_id)
        REFERENCES ${SCHEMA}.branches (company_id, id) ${DEFERRED},
      DROP CONSTRAINT invite_roles_role_id_foreign,
      DROP CONSTRAINT invite_roles_branch_id_foreign
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX invite_roles_uq
    ON ${SCHEMA}.invite_roles (invite_id, role_id, COALESCE(branch_id, 0))
  `);

  // 3. connector_jobs: branch belongs to the job's company (and a branch needs a company)
  await knex.raw(`
    ALTER TABLE ${SCHEMA}.connector_jobs
      ADD CONSTRAINT connector_jobs_company_branch_foreign FOREIGN KEY (company_id, branch_id)
        REFERENCES ${SCHEMA}.branches (company_id, id) ${DEFERRED},
      ADD CONSTRAINT connector_jobs_branch_needs_company CHECK (branch_id IS NULL OR company_id IS NOT NULL),
      DROP CONSTRAINT connector_jobs_branch_id_foreign
  `);
  for (const name of ["member_roles_company_id_role_id_foreign", "member_roles_company_id_branch_id_foreign"]) {
    await knex.raw(`ALTER TABLE ${SCHEMA}.member_roles ALTER CONSTRAINT ${name} ${DEFERRED}`);
  }

  // 4. delete rules. A person's role rows go with them; "who did it" columns are emptied;
  //    a company's branches, roles, invites and assignments go with the company.
  await deleteRules(knex, [
    ["member_roles", "member_roles_user_id_foreign", "user_id", "users (id)", "CASCADE"],
    ["member_roles", "member_roles_granted_by_foreign", "granted_by", "users (id)", "SET NULL"],
    ["branches", "branches_created_by_foreign", "created_by", "users (id)", "SET NULL"],
    ["connector_jobs", "connector_jobs_requested_by_user_id_foreign", "requested_by_user_id", "users (id)", "SET NULL"],
    ["branches", "branches_company_id_foreign", "company_id", "companies (id)", "CASCADE"],
    ["roles", "roles_company_id_foreign", "company_id", "companies (id)", "CASCADE"],
    ["invites", "invites_company_id_foreign", "company_id", "companies (id)", "CASCADE"],
  ]);
  await knex.raw(`
    ALTER TABLE ${SCHEMA}.member_roles
      ADD CONSTRAINT member_roles_company_id_foreign FOREIGN KEY (company_id)
        REFERENCES ${SCHEMA}.companies (id) ON DELETE CASCADE
  `);
}

// Fails on purpose if 'member' rows exist: change or remove them first.
export async function down(knex) {
  await knex.raw(`ALTER TABLE ${SCHEMA}.member_roles DROP CONSTRAINT IF EXISTS member_roles_company_id_foreign`);
  for (const name of ["member_roles_company_id_role_id_foreign", "member_roles_company_id_branch_id_foreign"]) {
    await knex.raw(`ALTER TABLE ${SCHEMA}.member_roles ALTER CONSTRAINT ${name} NOT DEFERRABLE`);
  }
  await deleteRules(knex, [
    ["member_roles", "member_roles_user_id_foreign", "user_id", "users (id)", null],
    ["member_roles", "member_roles_granted_by_foreign", "granted_by", "users (id)", null],
    ["branches", "branches_created_by_foreign", "created_by", "users (id)", null],
    ["connector_jobs", "connector_jobs_requested_by_user_id_foreign", "requested_by_user_id", "users (id)", null],
    ["branches", "branches_company_id_foreign", "company_id", "companies (id)", null],
    ["roles", "roles_company_id_foreign", "company_id", "companies (id)", null],
    ["invites", "invites_company_id_foreign", "company_id", "companies (id)", null],
  ]);

  await knex.raw(`
    ALTER TABLE ${SCHEMA}.connector_jobs
      DROP CONSTRAINT IF EXISTS connector_jobs_company_branch_foreign,
      DROP CONSTRAINT IF EXISTS connector_jobs_branch_needs_company,
      ADD CONSTRAINT connector_jobs_branch_id_foreign FOREIGN KEY (branch_id) REFERENCES ${SCHEMA}.branches (id)
  `);

  await knex.raw(`DROP INDEX IF EXISTS ${SCHEMA}.invite_roles_uq`);
  // Dropping the column drops the three company keys that use it.
  await knex.raw(`ALTER TABLE ${SCHEMA}.invite_roles DROP COLUMN company_id CASCADE`);
  await knex.raw(`ALTER TABLE ${SCHEMA}.invites DROP CONSTRAINT IF EXISTS invites_company_id_id_unique`);
  await knex.raw(`
    ALTER TABLE ${SCHEMA}.invite_roles
      ADD CONSTRAINT invite_roles_role_id_foreign FOREIGN KEY (role_id) REFERENCES ${SCHEMA}.roles (id),
      ADD CONSTRAINT invite_roles_branch_id_foreign FOREIGN KEY (branch_id) REFERENCES ${SCHEMA}.branches (id)
  `);

  await knex.raw(`ALTER TABLE ${SCHEMA}.invites ALTER COLUMN role SET DEFAULT 'staff'`);
  await setRoleCheck(knex, "invites", OLD_ROLES);
  await setRoleCheck(knex, "company_members", OLD_ROLES);
}
