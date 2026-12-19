import { z } from "zod";

export const chassisQuerySchema = z.object({
    companyId: z.string()
        .regex(/^[1-9]\d*$/)
        .transform(Number)
        .pipe(z.number().int().min(1).max(2147483647))
});
