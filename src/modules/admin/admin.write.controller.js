import { z } from "zod";
import { EDITABLE_PAGE_KEYS, EDITABLE_ROLES } from "../../utils/pagePermissions.js";
import { GLOBALLY_ENABLED_FEATURES } from "../../utils/featureFlags.js";
import { clientDetailsParamsSchema } from "./admin.schema.js";
import { AdminError, resolveSyncFailure, saveClientConfig } from "./admin.write.js";

const text = z.string().trim().min(1).max(500);
const flags = (keys) => z.object(Object.fromEntries(keys.map((k) => [k, z.boolean().optional()]))).strict();
const count = z.number().int().min(0).max(1000000);

export const clientConfigSchema = z.object({
    reason: text,
    plan: z.enum(["Trial", "Basic", "Standard", "Pro"]).nullable().optional(),
    clientStatus: z.enum(["Active", "Trial", "Suspended"]).nullable().optional(),
    limits: z.object({
        seats: count.nullable().optional(),
        rows: count.nullable().optional(),
        cooldown: count.nullable().optional(),
        mb: count.nullable().optional()
    }).strict().optional(),
    switches: flags(["pushes", "sync", "autosync", "bulk", "ocr", "readonly"]).optional(),
    alerts: z.object({
        consecutive: z.number().int().min(1).max(1000).optional(),
        hours: z.number().int().min(1).max(10000).optional(),
        email: z.boolean().optional(),
        chat: z.boolean().optional()
    }).strict().optional(),
    addons: z.record(
        z.string().regex(/^[a-z0-9_]{1,64}$/).refine((key) => !GLOBALLY_ENABLED_FEATURES.includes(key), "Always on"),
        z.boolean()
    ).optional(),
    pages: z.object(
        Object.fromEntries(EDITABLE_ROLES.map((role) => [role, flags(EDITABLE_PAGE_KEYS).optional()]))
    ).strict().optional()
}).strict();

const handle = (schema, work) => async (req, res) => {
    const params = clientDetailsParamsSchema.safeParse(req.params);
    const body = schema.safeParse(req.body);
    if (!params.success || !body.success) {
        return res.status(400).json({ status: "error", message: "Invalid request" });
    }

    try {
        const data = await work(params.data.companyId, body.data, req.platformAdmin.id);
        return res.status(200).json({ status: "success", data });
    } catch (error) {
        if (error instanceof AdminError) {
            return res.status(error.status).json({ status: "error", message: error.message });
        }
        console.error("ADMIN WRITE ERROR:", error.message);
        return res.status(500).json({ status: "error", message: "Failed to save" });
    }
};

export const saveClientConfigController = handle(clientConfigSchema, saveClientConfig);

export const resolveSyncFailureController = handle(
    z.object({ note: text }).strict(),
    (companyId, { note }, adminId) => resolveSyncFailure(companyId, note, adminId)
);
