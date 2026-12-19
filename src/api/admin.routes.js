import express from "express";
import { verifySession } from "supertokens-node/recipe/session/framework/express/index.js";

import { requirePlatformAdmin } from "../middleware/platformAdmin.middleware.js";
import { createAdminRouter } from "../modules/admin/admin.routes.js";

const router = express.Router();

router.use(verifySession());

router.use(
    createAdminRouter(requirePlatformAdmin())
);

export default router;