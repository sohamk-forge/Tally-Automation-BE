import {
    PAGE_KEYS,
    ADMIN_ONLY_PAGE_KEYS,
    getRolePermissionMatrix
} from "../../utils/pagePermissions.js";

export async function getClientPagePermissions(companyId) {
    const matrix = await getRolePermissionMatrix(companyId);

    return PAGE_KEYS.map(pageKey => {
        const locked = ADMIN_ONLY_PAGE_KEYS.includes(pageKey);

        return {
            pageKey,
            admin: true,
            accountant: locked
                ? false
                : matrix.accountant[pageKey],
            staff: locked
                ? false
                : matrix.staff[pageKey],
            locked
        };
    });
}