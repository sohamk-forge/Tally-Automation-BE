/**
 * IT Team: a way into the app, not a company role. IT manages users and branches and sees no business data.
 *
 *   company_members  is_it_team: this person is IT for this company. Their old-style role stays 'member'
 *   invites          is_it_team: an invite to join as IT. We may send one, so it can have no inviting user
 *
 * The application must also keep IT people free of business roles (member_roles).
 */

const SCHEMA = "app_test";

export async function up(knex) {
  await knex.raw(`
    ALTER TABLE ${SCHEMA}.company_members
      ADD COLUMN is_it_team boolean NOT NULL DEFAULT false,
      ADD CONSTRAINT company_members_it_team_check CHECK (NOT is_it_team OR role = 'member')
  `);

  await knex.raw(`
    ALTER TABLE ${SCHEMA}.invites
      ADD COLUMN is_it_team boolean NOT NULL DEFAULT false,
      ALTER COLUMN invited_by_user_id DROP NOT NULL,
      ADD CONSTRAINT invites_sender_check CHECK (invited_by_user_id IS NOT NULL OR is_it_team),
      ADD CONSTRAINT invites_it_team_check CHECK (NOT is_it_team OR (company_id IS NOT NULL AND role = 'member'))
  `);
}

// IT people stay as 'member' with no rights. Invites we sent ourselves are removed.
export async function down(knex) {
  await knex.raw(`DELETE FROM ${SCHEMA}.invites WHERE invited_by_user_id IS NULL`);
  await knex.raw(`
    ALTER TABLE ${SCHEMA}.invites
      DROP CONSTRAINT IF EXISTS invites_sender_check,
      DROP CONSTRAINT IF EXISTS invites_it_team_check,
      ALTER COLUMN invited_by_user_id SET NOT NULL,
      DROP COLUMN is_it_team
  `);
  await knex.raw(`
    ALTER TABLE ${SCHEMA}.company_members
      DROP CONSTRAINT IF EXISTS company_members_it_team_check,
      DROP COLUMN is_it_team
  `);
}
