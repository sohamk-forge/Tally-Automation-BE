import { z } from "zod";

// API 1 validation
export const clientListQuerySchema = z.object({
    q: z.string().trim().optional(),

    status: z.enum(["active", "archived", "all"])
        .default("active"),

    issues: z.enum(["true", "false"])
        .default("false")
        .transform(value => value === "true"),

    plan_status: z.enum(["Active", "Trial", "Suspended"]).optional(),

    page: z.coerce.number()
        .int()
        .min(1)
        .default(1),

    limit: z.coerce.number()
        .int()
        .min(1)
        .max(100)
        .default(50)
});

// API 2 validation
const positiveId = z.string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(2147483647));

export const clientDetailsParamsSchema = z.object({
    companyId: positiveId
});

export const clientDetailsQuerySchema = z.object({
    auditCursor: positiveId.optional()
});
export const clientSyncHealthQuerySchema = z.object({
    limit: z.coerce.number()
        .int()
        .min(1)
        .max(100)
        .default(10)
});

export const syncOverviewQuerySchema = z.object({
    range: z.enum(["24h", "7d"]).default("24h"),

    cause: z.enum([
        "all", "tally", "conn", "lic", "time", "data"
    ]).default("all"),

    summaryOnly: z.enum(["true", "false"])
        .default("false")
        .transform(value => value === "true")
});