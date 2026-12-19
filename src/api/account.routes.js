import express from "express";
import supertokens from "supertokens-node";
import { deleteUser } from "supertokens-node";
import { verifySession } from "supertokens-node/recipe/session/framework/express/index.js";
import { getLocalUserId } from "../utils/getLocalUserId.js";
import { changePasswordForUser, getHasPassword, setPasswordForUser } from "../services/account.service.js";
import { acceptItInvite } from "../services/itTeam.service.js";
import pool from "../db/index.js";
import { DB_SCHEMA } from "../config/db.js";

const router = express.Router();

/* =========================================
   ACCOUNT STATUS
   Frontend uses this to know whether to force the "set a password" screen
   (invited teammates first log in via a passwordless magic link, which has
   no password attached).
========================================= */
router.get("/status", verifySession(), async (req, res) => {
  try {
    const userId = await getLocalUserId(req.session.getUserId());
    if (!userId) {
      return res.status(404).json({ status: "error", message: "No profile found for this account" });
    }

    const hasPassword = await getHasPassword(userId);
    return res.json({ status: "success", data: { userId, hasPassword } });
  } catch (err) {
    console.log("ACCOUNT STATUS ERROR:", err);
    return res.status(500).json({ status: "error", message: err.message });
  }
});

/* =========================================
   SET PASSWORD
   Converts the current passwordless-only login into a real EmailPassword
   one. Revokes the current (passwordless) session afterward — the user
   signs back in with their new password from the normal login form.
========================================= */
router.post("/set-password", verifySession(), async (req, res) => {
  try {
    const supertokensUserId = req.session.getUserId();
    const userId = await getLocalUserId(supertokensUserId);
    if (!userId) {
      return res.status(404).json({ status: "error", message: "No profile found for this account" });
    }

    const { password } = req.body;
    if (!password || password.length < 8) {
      return res.status(400).json({ status: "error", message: "Password must be at least 8 characters" });
    }

    const supertokensUser = await supertokens.getUser(supertokensUserId);
    const email = supertokensUser?.emails?.[0];
    if (!email) {
      return res.status(400).json({ status: "error", message: "Could not resolve account email" });
    }

    const result = await setPasswordForUser(userId, email, password);
    if (result.error) {
      return res.status(400).json({ status: "error", message: result.error });
    }

    // Signed in through an emailed link (so the inbox is theirs) and now has a password:
    // this is the moment an IT Team invite is accepted.
    const isPasswordlessOnly = supertokensUser.loginMethods.every((lm) => lm.recipeId === "passwordless");
    if (isPasswordlessOnly) {
      await acceptItInvite(result.supertokensUserId, email);
    }

    await req.session.revokeSession();

    // The old passwordless-only identity is no longer needed once the user
    // has a real EmailPassword login — clean it up rather than leaving a
    // duplicate, unusable login method behind.
    if (isPasswordlessOnly) {
      await deleteUser(supertokensUserId);
    }

    return res.json({ status: "success", message: "Password set. Please sign in again." });
  } catch (err) {
    console.log("SET PASSWORD ERROR:", err);
    return res.status(500).json({ status: "error", message: err.message });
  }
});

/* =========================================
   CHANGE PASSWORD
   For users who already have a password. Verifies the current password,
   then updates it. The current session stays signed in.
========================================= */
router.post("/change-password", verifySession(), async (req, res) => {
  try {
    const supertokensUserId = req.session.getUserId();
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ status: "error", message: "Current and new password are required" });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({ status: "error", message: "Password must be at least 8 characters" });
    }
    if (newPassword === currentPassword) {
      return res.status(400).json({ status: "error", message: "New password must be different from the current one" });
    }

    const supertokensUser = await supertokens.getUser(supertokensUserId);
    const email = supertokensUser?.emails?.[0];
    if (!email) {
      return res.status(400).json({ status: "error", message: "Could not resolve account email" });
    }

    const result = await changePasswordForUser(email, currentPassword, newPassword);
    if (result.error === "WRONG_CURRENT_PASSWORD") {
      return res.status(400).json({ status: "error", message: "Current password is incorrect" });
    }
    if (result.error) {
      return res.status(400).json({ status: "error", message: result.error });
    }

    return res.json({ status: "success", message: "Password changed" });
  } catch (err) {
    console.log("CHANGE PASSWORD ERROR:", err);
    return res.status(500).json({ status: "error", message: err.message });
  }
});

/* =========================================
   SAVE COMPANY INFO
   Persists the onboarding "tell us about your company" form (post-signup,
   pre-Tally-pairing) against the acting user. Upsert so re-submitting the
   step (e.g. going back) doesn't fail on the unique constraint.
========================================= */
router.post("/company-info", verifySession(), async (req, res) => {
  try {
    const userId = await getLocalUserId(req.session.getUserId());
    if (!userId) {
      return res.status(404).json({ status: "error", message: "No profile found for this account" });
    }

    const { company_name, org_type, category, team_size, business_type } = req.body;
    if (!company_name || !org_type || !category || !team_size) {
      return res.status(400).json({ status: "error", message: "Missing required fields" });
    }

    await pool.query(
      `
      INSERT INTO ${DB_SCHEMA}.user_company_profile
        (user_id, company_name, org_type, category, team_size, business_type)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (user_id) DO UPDATE SET
        company_name = EXCLUDED.company_name,
        org_type = EXCLUDED.org_type,
        category = EXCLUDED.category,
        team_size = EXCLUDED.team_size,
        business_type = EXCLUDED.business_type,
        updated_at = NOW()
      `,
      [userId, company_name, org_type, category, team_size, business_type || null]
    );

    return res.json({ status: "success", message: "Company info saved" });
  } catch (err) {
    console.log("SAVE COMPANY INFO ERROR:", err);
    return res.status(500).json({ status: "error", message: err.message });
  }
});

export default router;
