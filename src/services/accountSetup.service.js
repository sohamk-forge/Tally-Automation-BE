/**
 * The step between "used the emailed link" and "has a password".
 *
 * An invite counts as accepted only once the person has a password, so a link that was opened and then
 * abandoned leaves the invite pending: it can be resent, cancelled, or finished with "Forgot password".
 */
import { deleteUser, listUsersByAccountInfo } from "supertokens-node";
import pool from "../db/index.js";
import { DB_SCHEMA as S } from "../config/db.js";
import { acceptItInvite } from "./itTeam.service.js";

const findProfile = async (email) => {
  const { rows } = await pool.query(
    `SELECT id, supertokens_user_id, has_password, email_verified FROM ${S}.users WHERE lower(email) = lower($1) LIMIT 1`,
    [email]
  );
  return rows[0] ?? null;
};

const hasPasswordLogin = async (email) => {
  const users = await listUsersByAccountInfo("public", { email });
  return users.some((u) => u.loginMethods.some((lm) => lm.recipeId === "emailpassword"));
};

/**
 * Runs when an emailed link has just signed someone in. `response` is SuperTokens' consume result.
 *
 * - They already have a password account with a verified email: the link proved the inbox, so accept any
 *   pending invite now and end this link session. They sign in with their password.
 * - Otherwise: point their profile at this login, so the app shows them the set-password screen.
 *   (An unverified password account does not count: whoever made it never proved the inbox was theirs.)
 */
export const onLinkUsed = async (response, email) => {
  const profile = await findProfile(email);
  if (!profile) return { existingAccount: false };
  const linkUserId = response.user.id;

  const existingAccount =
    profile.has_password !== false && profile.email_verified !== false && (await hasPasswordLogin(email));

  if (!existingAccount) {
    await pool.query(
      `UPDATE ${S}.users SET supertokens_user_id = $1, has_password = FALSE, email_verified = TRUE WHERE id = $2`,
      [linkUserId, profile.id]
    );
    return { existingAccount: false };
  }

  await acceptItInvite(profile.supertokens_user_id, email);
  await response.session.revokeSession();
  const linkOnly = response.user.loginMethods.every((lm) => lm.recipeId === "passwordless");
  if (linkOnly && linkUserId !== profile.supertokens_user_id) await deleteUser(linkUserId);
  return { existingAccount: true };
};

// "Forgot password" from someone with no password yet: an unfinished invite, or a profile left without one.
export const needsSetPasswordLink = async (email) => {
  if (typeof email !== "string" || !email.trim()) return false;
  const address = email.trim();
  const profile = await findProfile(address);
  if (profile?.has_password === false) return true;

  const { rows } = await pool.query(
    `SELECT 1 FROM ${S}.invites WHERE lower(email) = lower($1) AND status = 'invited' LIMIT 1`,
    [address]
  );
  return rows.length > 0 && !(await hasPasswordLogin(address));
};
