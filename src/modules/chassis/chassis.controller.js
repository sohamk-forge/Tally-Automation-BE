import { chassisQuerySchema } from "./chassis.schema.js";
import { listChassisNumbers } from "./chassis.service.js";

export async function getChassisNumbersController(
    req, res, fetchChassis = listChassisNumbers
) {
    const parsed = chassisQuerySchema.safeParse(req.query);

    if (!parsed.success) {
        return res.status(400).json({
            status: "error",
            message: "Invalid companyId"
        });
    }

    try {
        const data = await fetchChassis(parsed.data.companyId);

        return res.status(200).json({
            status: "success",
            data
        });
    } catch (error) {
        console.error("Chassis retrieval failed:", error.message);

        return res.status(500).json({
            status: "error",
            message: "Failed to retrieve chassis numbers"
        });
    }
}
