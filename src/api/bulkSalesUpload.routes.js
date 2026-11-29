import express from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import pool from "../db/index.js";
import { verifySession } from "supertokens-node/recipe/session/framework/express/index.js";
import { getLocalUserId } from "../utils/getLocalUserId.js";

import { DB_SCHEMA } from "../config/db.js";
import {
  bulkSalesQueue,
  BULK_SALES_JOB_OPTIONS,
  getBulkSalesJobId
} from "../queues/bulkSales.queue.js";
import { requestedCompanyId, companyMatchSql } from "../utils/requestCompanyId.js";

const router = express.Router();

// Ensure uploads directory exists
const UPLOAD_DIR = "uploads/bulk-sales";
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

const upload = multer({
  dest: UPLOAD_DIR,
  limits: {
    fileSize: 10 * 1024 * 1024 // 10 MB max
  },
  fileFilter: (req, file, cb) => {
    if (/\.(xlsx|xls)$/i.test(file.originalname || "")) cb(null, true);
    else cb(new Error("INVALID_FORMAT"));
  }
});

// Excel only. Decided by extension (browsers on machines without Office send
// .xlsx/.xls as application/octet-stream, so the mimetype is unreliable).
// A rejected file gets a clean 415 JSON "Invalid format" instead of falling
// through to Express's default HTML 500.
const uploadExcelFile = (req, res, next) => {
  upload.single("file")(req, res, (err) => {
    if (err?.message === "INVALID_FORMAT") {
      return res.status(415).json({
        success: false,
        message: "Invalid format. Only Excel files (.xlsx, .xls) are allowed."
      });
    }
    if (err?.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ success: false, message: "File is too large. Maximum size is 10 MB." });
    }
    if (err) return res.status(400).json({ success: false, message: err.message });
    next();
  });
};


/* =========================================
   BULK SALES UPLOAD

   verifySession() runs BEFORE multer on purpose: an unauthenticated request
   is rejected before a file is ever written to disk, so there is no orphan
   temp file to clean up.

   userId comes from the session, never from req.body. Accepting it from the
   client would let anyone route work to another user's connector — which is
   exactly the failure this whole ownership chain exists to prevent.

   The identity has to survive two queue hops to be useful:

     upload (userId from session)
       -> bulkSalesQueue { ..., userId }
       -> bulkSales.worker: extracts the Excel, inserts rows
       -> salesQueue { salesId, userId }          <- worker must pass it on
       -> pushSalesInvoice.worker
       -> resolveConnectorForCompany(companyId, userId)
       -> connector_jobs.user_id = the uploader's own live connector

   Dropping userId at any hop puts the invoices in whichever connector the
   fallback happens to pick — i.e. someone else's Tally.
========================================= */

router.post(
  "/bulk-sales-upload",
  verifySession(),
  uploadExcelFile,
  async (req, res) => {

    try {

      const userId = await getLocalUserId(req.session.getUserId());

      if (!userId) {
        if (req.file?.path) {
          fs.unlink(req.file.path, () => {});
        }

        return res.status(404).json({
          status: "error",
          message: "No profile found for this account"
        });
      }

      const company = req.body.company?.trim();

      if (!company) {
        if (req.file?.path) {
          fs.unlink(req.file.path, () => {});
        }

        return res.status(400).json({
          status: "error",
          message: "company is required"
        });
      }

      if (!req.file) {
        return res.status(400).json({
          status: "error",
          message: "Excel file is required"
        });
      }

      // Scoped to this acting user's own pairing, not a bare global name
      // match — see the identical fix + rationale in salesInvoices.routes.js.
      const companyResult = await pool.query(
        `
        SELECT c.id
        FROM ${DB_SCHEMA}.companies c
        JOIN ${DB_SCHEMA}.connector_pairing_tokens cpt ON cpt.company_id = c.id
        WHERE cpt.user_id = $1
          AND cpt.is_used = TRUE
          AND ${companyMatchSql("$2", "$3")}
        ORDER BY c.id DESC
        LIMIT 1
        `,
        [userId, company, requestedCompanyId(req)]
      );

      if (!companyResult.rows.length) {
        // Clean up uploaded file if company not found
        fs.unlink(req.file.path, () => {});

        return res.status(400).json({
          status: "error",
          message: `Company not found: ${company}`
        });
      }

      const companyId = companyResult.rows[0].id;
      const batchId   = Date.now();

      await bulkSalesQueue.add(
        "bulk-sales",
        {
          batchId,
          company,
          companyId,
          filePath:         req.file.path,
          originalFilename: req.file.originalname,

          // Authenticated user who requested this bulk push. bulkSales.worker
          // MUST forward this onto every salesQueue job it creates, or the
          // individual invoices lose their owner and get routed by fallback.
          userId
        },
        {
          ...BULK_SALES_JOB_OPTIONS,
          jobId: getBulkSalesJobId(batchId)
        }
      );

      console.log("Bulk sales upload queued", {
        batchId,
        companyId,
        userId,
        filename: req.file.originalname
      });

      return res.status(200).json({
        status:   "success",
        message:  "Bulk sales upload queued successfully",
        batchId,                          // return so client can poll status
        filename: req.file.originalname
      });

    } catch (error) {

      // Clean up uploaded file on unexpected error
      if (req.file?.path) {
        fs.unlink(req.file.path, () => {});
      }

      console.error("Bulk sales upload error:", error);

      return res.status(500).json({
        status:  "error",
        message: error.message
      });

    }

  }
);

export default router;