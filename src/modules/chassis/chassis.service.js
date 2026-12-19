import { getChassisNumbers } from "./chassis.repository.js";

export async function listChassisNumbers(companyId) {
    const chassisNumbers = await getChassisNumbers(companyId);

    return {
        companyId,
        total: chassisNumbers.length,
        chassisNumbers
    };
}
