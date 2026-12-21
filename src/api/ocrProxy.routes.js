/**
 * The invoice reading (OCR) service, reached through this backend. Mounted at /api/ocr.
 *
 * The OCR service has no login of its own and files bills under whatever company id it is sent.
 * So every call names the company as ?company_id=, the caller's access to it is checked here, and
 * the id sent on to the OCR service is that checked one, never one from the request body or path.
 * The OCR service's own port must stay closed to the network, or this check can be skipped.
 */
import express from "express";
import multer from "multer";
import { Readable } from "node:stream";
import { assertCompanyAccess } from "../middleware/companyAccess.middleware.js";

const ocrBase = () => (process.env.OCR_SERVICE_URL || "http://localhost:3000").replace(/\/+$/, "");
const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const UNREACHABLE = "The invoice reading service is not reachable";

const fail = (res, status, message) => res.status(status).json({ status: "error", message, error: message });

// canUse is replaceable so the routes can be tested without a database or SuperTokens.
export const createOcrRouter = ({ canUse = assertCompanyAccess } = {}) => {
  const router = express.Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024, files: 1 },
    defParamCharset: "utf8", // keep non-English file names as they were typed
  }).single("file");

  router.use(async (req, res, next) => {
    try {
      const companyId = String(req.query.company_id ?? "");
      if (!/^[1-9]\d*$/.test(companyId)) return fail(res, 400, "company_id is required");
      if (!(await canUse(req, res, companyId))) return undefined; // it has already answered
      req.ocrCompany = companyId;
      return next();
    } catch (err) {
      return next(err);
    }
  });

  router.param("id", (req, res, next, id) => (SAFE_ID.test(id) ? next() : fail(res, 400, "Invalid id")));

  const forward = async (res, path, query = {}, init = {}) => {
    const search = new URLSearchParams(query).toString();
    let upstream;
    try {
      upstream = await fetch(`${ocrBase()}${path}${search ? `?${search}` : ""}`, init);
    } catch (err) {
      console.log("OCR PROXY ERROR:", err.cause?.code || err.message);
      return fail(res, 502, UNREACHABLE);
    }
    res.status(upstream.status);
    for (const header of ["content-type", "content-disposition"]) {
      const value = upstream.headers.get(header);
      if (value) res.set(header, value);
    }
    if (!upstream.body) return res.end();
    return Readable.fromWeb(upstream.body).on("error", () => res.destroy()).pipe(res);
  };

  router.post("/upload", (req, res, next) => upload(req, res, (err) => {
    if (err) return fail(res, err.code === "LIMIT_FILE_SIZE" ? 413 : 400, err.code === "LIMIT_FILE_SIZE" ? "The file is larger than 50 MB" : "Could not read the file");
    if (!req.file) return fail(res, 400, "No file uploaded");
    const form = new FormData();
    form.append("file", new Blob([req.file.buffer], { type: req.file.mimetype }), req.file.originalname);
    form.append("userId", req.ocrCompany);
    return forward(res, "/upload", {}, { method: "POST", body: form }).catch(next);
  }));

  const route = (method, path, to) => router[method](path, (req, res, next) => to(req, res).catch(next));

  route("get", "/invoices", (req, res) => {
    const page = Object.fromEntries(["limit", "offset", "status"].filter((k) => typeof req.query[k] === "string").map((k) => [k, req.query[k]]));
    return forward(res, `/invoices/${req.ocrCompany}`, page);
  });
  route("get", "/invoices/file/:id", (req, res) => forward(res, `/invoices/file/${req.params.id}`, { userId: req.ocrCompany }));
  route("delete", "/invoices/:id", (req, res) => forward(res, `/purchase-invoice-delete/${req.params.id}`, { userId: req.ocrCompany }, { method: "DELETE" }));
  route("patch", "/invoices/:id/mark-pushed", (req, res) => forward(res, `/invoices/${req.params.id}/mark-pushed`, { userId: req.ocrCompany }, { method: "PATCH" }));
  route("get", "/extract/progress/:id", (req, res) => forward(res, `/extract/progress/${req.params.id}`, { userId: req.ocrCompany }));

  return router;
};
