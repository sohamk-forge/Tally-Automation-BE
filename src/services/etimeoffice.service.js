function getConfig() {
    const corporateId = process.env.ETIMEOFFICE_CORPORATE_ID;
    const username = process.env.ETIMEOFFICE_USERNAME;
    const password = process.env.ETIMEOFFICE_PASSWORD;

    if (!corporateId || !username || !password) {
        throw new Error(
            "E-TimeOffice credentials are not configured"
        );
    }

    return {
        baseUrl:
            process.env.ETIMEOFFICE_BASE_URL ||
            "https://api.etimeoffice.com/api",

        corporateId,
        username,
        password,

        authFlag:
            process.env.ETIMEOFFICE_AUTH_FLAG || "True",

        timeout: Number(
            process.env.ETIMEOFFICE_TIMEOUT_MS || 30000
        )
    };
}


// Generate Basic Authentication header
function getAuthHeader(config) {
    const credentials =
        `${config.corporateId}:` +
        `${config.username}:` +
        `${config.password}:` +
        `${config.authFlag}`;

    const token = Buffer.from(credentials)
        .toString("base64");

    return `Basic ${token}`;
}


// Common E-TimeOffice API request
async function makeRequest(endpoint, params = {}) {
    const config = getConfig();

    const url = new URL(
        `${config.baseUrl.replace(/\/+$/, "")}/${endpoint}`
    );

    if (url.protocol !== "https:") {
        throw new Error("E-TimeOffice requires HTTPS");
    }

    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) {
            url.searchParams.set(key, String(value));
        }
    }

    try {
        const response = await fetch(url, {
            method: "GET",

            headers: {
                Authorization: getAuthHeader(config),
                "Content-Type": "application/json",
                Accept: "application/json"
            },

            redirect: "error",
            signal: AbortSignal.timeout(config.timeout)
        });

        if (!response.ok) {
            throw new Error(
                `E-TimeOffice HTTP error: ${response.status}`
            );
        }

        const data = await response.json();

        if (data?.Error === true) {
            throw new Error(
                "E-TimeOffice returned an API error"
            );
        }

        return data;

    } catch (error) {
        throw new Error(
            `E-TimeOffice ${endpoint} failed: ${error.message}`
        );
    }
}


// API 1: Download raw punch data
export async function downloadPunchData({
    empcode = "ALL",
    fromDate,
    toDate
}) {
    return makeRequest("DownloadPunchData", {
        Empcode: empcode,
        FromDate: fromDate,
        ToDate: toDate
    });
}


// API 2: Download punch data with machine ID
export async function downloadPunchDataMCID({
    empcode = "ALL",
    fromDate,
    toDate
}) {
    return makeRequest("DownloadPunchDataMCID", {
        Empcode: empcode,
        FromDate: fromDate,
        ToDate: toDate
    });
}


// API 3: Download IN/OUT attendance
export async function downloadInOutPunchData({
    empcode = "ALL",
    fromDate,
    toDate
}) {
    return makeRequest("DownloadInOutPunchData", {
        Empcode: empcode,
        FromDate: fromDate,
        ToDate: toDate
    });
}


// API 4: Download latest punch records
export async function downloadLastPunchData({
    empcode = "ALL",
    lastRecord
}) {
    if (
        typeof lastRecord !== "string" ||
        !/^(0[1-9]|1[0-2])\d{4}\$\d+$/.test(lastRecord)
    ) {
        throw new Error(
            "LastRecord must follow MMyyyy$ID format"
        );
    }

    return makeRequest("DownloadLastPunchData", {
        Empcode: empcode,
        LastRecord: lastRecord
    });
}