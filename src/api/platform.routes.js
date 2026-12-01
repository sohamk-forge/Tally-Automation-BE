/**
 * Our admin page, mounted at /api/platform: set up a company and invite its IT Team.
 * It shows company names, ids and IT emails only, never business data.
 *
 * Mounted ABOVE loggerMiddleware in app.js, so the password is never written to audit_logs.
 * Refusals use 403, not 401: the frontend's SuperTokens SDK treats a 401 as an expired user session.
 */
import express from "express";
import rateLimit from "express-rate-limit";
import * as admin from "../services/platformAdmin.service.js";
import * as it from "../services/itTeam.service.js";
import { sendLoginLink } from "../services/loginLink.service.js";

const fail = (res, status, message, code) => res.status(status).json({ status: "error", message, code });

export const createPlatformRouter = ({ sendLink = sendLoginLink } = {}) => {
  const router = express.Router();

  const handle = (work) => async (req, res) => {
    try {
      const data = await work(req);
      return res.json({ status: "success", data: data ?? null });
    } catch (err) {
      if (err instanceof it.ItError) return fail(res, err.status, err.message);
      console.log("PLATFORM ADMIN ERROR:", err);
      return fail(res, 500, "Something went wrong");
    }
  };

  // Five wrong attempts from one address, then wait.
  const loginLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    skipSuccessfulRequests: true,
    handler: (req, res) => fail(res, 429, "Too many attempts. Try again in 15 minutes."),
  });

  router.post("/login", loginLimit, (req, res) => {
    if (!admin.isPlatformAdminConfigured()) {
      return fail(res, 503, `Admin sign-in is not set up on the server (PLATFORM_ADMIN_ID and a PLATFORM_ADMIN_PASSWORD of at least ${admin.MIN_PASSWORD_LENGTH} characters).`);
    }
    const session = admin.login(req.body?.admin_id, req.body?.password);
    if (!session) return fail(res, 403, "Wrong admin ID or password");
    return res.json({ status: "success", data: session });
  });

  router.use((req, res, next) =>
    admin.isValidToken(req.get("x-platform-token"))
      ? next()
      : fail(res, 403, "Sign in again", "platform_login"));

  router.get("/companies", handle(() => it.listCompaniesForPlatform()));

  router.post("/invites", handle(async (req) => {
    const result = await it.inviteItTeam({
      companyId: req.body?.company_id,
      name: req.body?.company_name,
      email: req.body?.email,
    });
    try {
      await sendLink(result.invite.email);
    } catch (err) {
      console.log("PLATFORM INVITE EMAIL ERROR:", err.message);
      throw new it.ItError(502, "Invite saved, but the email could not be sent. Send it again to retry.");
    }
    return result;
  }));

  router.delete("/companies/:companyId/invites/:inviteId", handle((req) =>
    it.cancelInvite(Number(req.params.companyId) || 0, req.params.inviteId)));

  return router;
};

export default createPlatformRouter;
