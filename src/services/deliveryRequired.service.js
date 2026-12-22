// Customer's requested delivery time is independent of operational handover.
const validationError = (message, status = 400) =>
    Object.assign(new Error(message), { status });

export function parseDeliveryRequiredAt(value, now = Date.now()) {
    const match = typeof value === "string" &&
        /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
    if (!match) {
        throw validationError("delivery_required_at must be an ISO 8601 date and time with timezone");
    }

    const [, year, month, day, hour, minute, second, timezone] = match;
    const y = Number(year), m = Number(month), d = Number(day);
    const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (y < 1000 || m < 1 || m > 12 || d < 1 || d > days[m - 1] ||
        Number(hour) > 23 || Number(minute) > 59 || Number(second || 0) > 59 ||
        (timezone !== "Z" && (Number(timezone.slice(1, 3)) > 23 || Number(timezone.slice(4)) > 59))) {
        throw validationError("Invalid delivery_required_at");
    }

    const timestamp = Date.parse(value);
    if (!Number.isFinite(timestamp)) {
        throw validationError("Invalid delivery_required_at");
    }
    if (timestamp <= now) {
        throw validationError("Customer-required delivery date must be in the future");
    }

    return new Date(timestamp).toISOString();
}

export function assertDeliveryRequiredEditable(booking) {
    if (booking.delivered_at || booking.stage === "delivered" ||
        booking.allocation_status === "delivered") {
        throw validationError("Bike is already delivered", 409);
    }
    const validStage =
        (booking.stage === "handover_scheduled" && booking.allocation_status === "allocated") ||
        (booking.stage === "allocation_approved" && booking.allocation_status === "approved");
    if (!validStage || !booking.handover_scheduled_at ||
        !booking.allocated_at || !booking.chassis_no) {
        throw validationError("Schedule handover for an active allocation first", 409);
    }
}

const istFormatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true
});

export function withDeliveryRequiredDisplay(pass) {
    return {
        ...pass,
        delivery_required_at: pass.delivery_required_at ?? null,
        delivery_required_display: pass.delivery_required_at
            ? istFormatter.format(new Date(pass.delivery_required_at)) + " IST"
            : null
    };
}

const escapeHtml = (value) => String(value ?? "—")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// Optional browser-printable view of the existing issued gate pass, not a new pass.
export function renderIssuedGatePass(pass) {
    const view = withDeliveryRequiredDisplay(pass);
    const rows = [
        ["Gate pass number", view.gate_pass_no],
        ["Booking ID", view.booking_id],
        ["Customer", view.customer_name],
        ["Mobile", view.customer_mobile],
        ["Address", view.customer_address],
        ["Vehicle", view.vehicle_model],
        ["Chassis number", view.chassis_no],
        ["Customer-required delivery date and time", view.delivery_required_display]
    ];
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Vehicle gate pass</title><style>
body{font:15px system-ui,sans-serif;max-width:720px;margin:30px auto;padding:20px;color:#17212c}
h1{font-size:24px}table{border-collapse:collapse;width:100%}
th,td{padding:10px;text-align:left;border-bottom:1px solid #ccc;overflow-wrap:anywhere}
th{width:45%}footer{margin-top:56px;display:flex;justify-content:space-between}
@media print{body{margin:0;padding:0}}
</style></head><body><h1>Vehicle gate pass</h1><table>${
        rows.map(([label, value]) => `<tr><th>${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`).join("")
    }</table><footer><span>Customer signature</span><span>Authorized signature</span></footer></body></html>`;
}
