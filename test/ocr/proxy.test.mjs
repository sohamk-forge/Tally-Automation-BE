/**
 * The OCR proxy: the company is checked on every call, and only the checked id reaches the OCR service.
 * The OCR service is a stand-in here; no database or SuperTokens is needed.
 */
import "dotenv/config";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import multer from "multer";

const { createOcrRouter } = await import("../../src/api/ocrProxy.routes.js");

const seen = [];
let ocr, app, base;

before(async () => {
    const fake = express();
    fake.post("/upload", multer({ defParamCharset: "latin1" }).single("file"), (req, res) => {
        seen.push({ method: "POST", url: req.originalUrl, userId: req.body.userId, name: Buffer.from(req.file.originalname, "latin1").toString("utf8"), size: req.file.size });
        res.json({ jobId: "7" });
    });
    fake.use((req, res) => {
        seen.push({ method: req.method, url: req.originalUrl });
        if (req.path.startsWith("/invoices/file/")) return res.type("application/pdf").send("%PDF-test");
        return res.status(req.path.includes("missing") ? 404 : 200).json({ ok: true });
    });
    ocr = fake.listen(0);
    process.env.OCR_SERVICE_URL = `http://127.0.0.1:${ocr.address().port}`;

    const server = express();
    // The caller may use company 5 only.
    server.use("/api/ocr", createOcrRouter({ canUse: async (req, res, id) => (id === "5" ? true : (res.status(403).json({ message: "no" }), false)) }));
    app = server.listen(0);
    base = `http://127.0.0.1:${app.address().port}/api/ocr`;
});
after(() => { app.close(); ocr.close(); });

const call = async (path, init) => {
    seen.length = 0;
    const res = await fetch(base + path, init);
    return { status: res.status, type: res.headers.get("content-type"), text: await res.text(), sent: seen.at(-1) };
};
const form = (extra = {}, name = "bill.pdf") => {
    const body = new FormData();
    body.append("file", new Blob(["12345"], { type: "application/pdf" }), name);
    for (const [k, v] of Object.entries(extra)) body.append(k, v);
    return body;
};

test("another company is refused and nothing reaches the OCR service", async () => {
    for (const [method, path] of [["GET", "/invoices"], ["DELETE", "/invoices/a1"], ["PATCH", "/invoices/a1/mark-pushed"], ["GET", "/invoices/file/a1"], ["GET", "/extract/progress/3"]]) {
        const r = await call(`${path}?company_id=9`, { method });
        assert.equal(r.status, 403, `${method} ${path}`);
        assert.equal(r.sent, undefined);
    }
    const up = await call("/upload?company_id=9", { method: "POST", body: form() });
    assert.equal(up.status, 403);
    assert.equal(up.sent, undefined);
});

test("a call without a proper company id is refused", async () => {
    for (const q of ["", "?company_id=abc", "?company_id=0", "?company_id=5&company_id=9"]) {
        assert.equal((await call(`/invoices${q}`)).status, 400, q);
    }
});

test("each call reaches the OCR service under the checked company", async () => {
    assert.equal((await call("/invoices?company_id=5&limit=200&offset=200&userId=9")).sent.url, "/invoices/5?limit=200&offset=200");
    assert.equal((await call("/invoices/a1?company_id=5&userId=9", { method: "DELETE" })).sent.url, "/purchase-invoice-delete/a1?userId=5");
    assert.equal((await call("/invoices/a1/mark-pushed?company_id=5", { method: "PATCH" })).sent.url, "/invoices/a1/mark-pushed?userId=5");
    assert.equal((await call("/extract/progress/3?company_id=5")).sent.url, "/extract/progress/3?userId=5");
});

test("an upload cannot name its own company, and keeps its file name", async () => {
    const r = await call("/upload?company_id=5", { method: "POST", body: form({ userId: "9" }, "बिल अप्रैल.pdf") });
    assert.equal(r.status, 200);
    assert.deepEqual({ userId: r.sent.userId, name: r.sent.name, size: r.sent.size }, { userId: "5", name: "बिल अप्रैल.pdf", size: 5 });
});

test("files and errors come back as the OCR service sent them", async () => {
    const file = await call("/invoices/file/a1?company_id=5");
    assert.match(file.type, /application\/pdf/);
    assert.equal(file.text, "%PDF-test");
    assert.equal((await call("/invoices/missing?company_id=5", { method: "DELETE" })).status, 404);
});

test("an id cannot climb to another path", async () => {
    const r = await call("/invoices/..%2F..%2Fhealth?company_id=5", { method: "DELETE" });
    assert.equal(r.status, 400);
    assert.equal(r.sent, undefined);
});

test("the OCR service being down is reported, not crashed on", async () => {
    const url = process.env.OCR_SERVICE_URL;
    process.env.OCR_SERVICE_URL = "http://127.0.0.1:1";
    const r = await call("/invoices?company_id=5");
    process.env.OCR_SERVICE_URL = url;
    assert.equal(r.status, 502);
});
