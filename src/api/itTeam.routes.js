/**
 * IT Team console, mounted at /api/it. Company routes are limited to that company's IT people,
 * except listing branches, which anyone in the company may do.
 */
import express from "express";
import { verifySession } from "supertokens-node/recipe/session/framework/express/index.js";
import { getLocalUserId } from "../utils/getLocalUserId.js";
import { sendLoginLink } from "../services/loginLink.service.js";
import * as it from "../services/itTeam.service.js";

// auth and sendLink are replaceable so the routes can be tested without SuperTokens or email.
export const createItTeamRouter = ({ auth = verifySession(), sendLink = sendLoginLink } = {}) => {
  const router = express.Router();

  const handle = (work) => async (req, res) => {
    try {
      const data = await work(req);
      return res.json({ status: "success", data: data ?? null });
    } catch (err) {
      if (err instanceof it.ItError) {
        return res.status(err.status).json({ status: "error", message: err.message });
      }
      console.log("IT TEAM ERROR:", err);
      return res.status(500).json({ status: "error", message: "Something went wrong" });
    }
  };

  router.get("/me", auth, handle(async (req) => {
    const userId = await getLocalUserId(req.session.getUserId());
    return { companies: userId ? await it.getItCompanies(userId) : [] };
  }));

  // Registered before the IT-only router below: other pages need the branch list too.
  // Creating and changing branches stays with the IT Team.
  router.get("/companies/:companyId/branches", auth, handle(async (req) => {
    const userId = await getLocalUserId(req.session.getUserId());
    const companyId = Number(req.params.companyId);
    if (!userId || !Number.isInteger(companyId) || !(await it.isCompanyUser(userId, companyId))) {
      throw new it.ItError(403, "You don't have access to this company");
    }
    return it.listBranches(companyId);
  }));

  const company = express.Router({ mergeParams: true });

  company.use(async (req, res, next) => {
    try {
      const userId = await getLocalUserId(req.session.getUserId());
      const companyId = Number(req.params.companyId);
      if (!userId || !Number.isInteger(companyId) || !(await it.isItMember(userId, companyId))) {
        return res.status(403).json({ status: "error", message: "Only this company's IT Team can do this" });
      }
      req.it = { userId, companyId };
      return next();
    } catch (err) {
      return next(err);
    }
  });

  company.get("/people", handle((req) => it.listPeople(req.it.companyId)));

  company.post("/invites", handle(async (req) => {
    const invite = await it.createItInvite({
      companyId: req.it.companyId,
      email: req.body?.email,
      isItTeam: req.body?.is_it_team === true,
      assignments: req.body?.assignments,
      invitedBy: req.it.userId,
    });
    try {
      await sendLink(invite.email);
    } catch (err) {
      console.log("IT INVITE EMAIL ERROR:", err.message);
      throw new it.ItError(502, "Invite saved, but the email could not be sent. Invite again to retry.");
    }
    return invite;
  }));

  company.delete("/invites/:inviteId", handle((req) => it.cancelInvite(req.it.companyId, req.params.inviteId)));

  company.put("/people/:userId/roles", handle((req) => it.setPersonRoles({
    companyId: req.it.companyId,
    userId: req.params.userId,
    assignments: req.body?.assignments,
    grantedBy: req.it.userId,
  })));

  company.delete("/people/:userId", handle((req) =>
    it.removePerson({ companyId: req.it.companyId, userId: req.params.userId })));

  company.get("/tally-options", handle((req) => it.getTallyOptions(req.it.companyId)));

  company.post("/branches", handle((req) => it.createBranch({
    companyId: req.it.companyId,
    code: req.body?.code,
    name: req.body?.name,
    tally: req.body?.tally,
    createdBy: req.it.userId,
  })));
  company.patch("/branches/:branchId", handle((req) => it.updateBranch({
    companyId: req.it.companyId,
    branchId: req.params.branchId,
    name: req.body?.name,
    isActive: req.body?.is_active,
    tally: req.body?.tally,
  })));

  const role = (req, roleId) => it.saveRole({
    companyId: req.it.companyId,
    roleId,
    name: req.body?.name,
    scope: req.body?.scope,
    pages: req.body?.pages,
  });
  company.get("/roles", handle((req) => it.listRoles(req.it.companyId)));
  company.post("/roles", handle((req) => role(req)));
  company.put("/roles/:roleId", handle((req) => role(req, req.params.roleId)));

  router.use("/companies/:companyId", auth, company);
  return router;
};

export default createItTeamRouter;
