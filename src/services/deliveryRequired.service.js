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

    const issuedDate = view.issued_at
        ? new Date(view.issued_at)
        : null;

    const dateDisplay = issuedDate &&
        !Number.isNaN(issuedDate.getTime())
        ? new Intl.DateTimeFormat("en-GB", {
            timeZone: "Asia/Kolkata",
            day: "2-digit",
            month: "short",
            year: "2-digit"
        }).format(issuedDate).replace(/\s+/g, "-")
        : "—";

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <title>New Vehicle Gate Pass</title>

    <style>
        @page {
            size: letter portrait;
            margin: 8mm 13mm;
        }

        * {
            box-sizing: border-box;
        }

        body {
            max-width: 8.5in;
            margin: 0 auto;
            padding: 8mm 13mm;
            color: #000;
            font: 14px Arial, sans-serif;
        }

        .gate-pass {
            break-inside: avoid;
        }

        .header {
            display: grid;
            grid-template-columns:
                minmax(0, 1fr) auto minmax(0, 1fr);
            align-items: start;
            gap: 12px;
            margin-bottom: 48px;
        }

        .pass-no, .issue-date {
            font-weight: bold;
            font-size: 12px;
            overflow-wrap: anywhere;
        }

        .issue-date {
            text-align: right;
        }

        h1 {
            font-size: 24px;
            margin: 0;
            text-align: center;
        }

        .detail-row {
            display: grid;
            grid-template-columns:
                160px 12px minmax(0, 1fr);
            align-items: start;
            margin: 6px 0;
        }

        .label {
            font-weight: bold;
        }

        .value {
            overflow-wrap: anywhere;
        }

        .address-mobile {
            display: grid;
            grid-template-columns: minmax(0, 1fr) auto;
            gap: 14px;
            align-items: start;
        }

        .mobile {
            font-weight: bold;
            white-space: nowrap;
        }

        .vehicle-details {
            border-top: 1px solid #000;
            margin-top: 9px;
            padding-top: 13px;
        }

        .vehicle-details .detail-row {
            margin-bottom: 14px;
        }

        .signatures {
            display: flex;
            justify-content: space-between;
            gap: 16px;
            margin-top: 68px;
            font-weight: bold;
        }

        @media print {
            body {
                max-width: none;
                margin: 0;
                padding: 0;
            }
        }
    </style>
</head>

<body>
    <main class="gate-pass">

        <!-- Gate Pass Header -->
        <header class="header">

            <div class="pass-no">
                No. : ${escapeHtml(view.gate_pass_no)}
            </div>

            <h1>New Vehicle Gate Pass</h1>

            <div class="issue-date">
                Date : ${escapeHtml(dateDisplay)}
            </div>

        </header>

        <!-- Customer Details -->
        <section>

            <div class="detail-row">

                <span class="label">Customer Name</span>
                <span>:</span>

                <strong class="value">
                    ${escapeHtml(view.customer_name)}
                </strong>

            </div>

            <div class="detail-row">

                <span class="label">Address</span>
                <span>:</span>

                <div class="address-mobile">

                    <span class="value">
                        ${escapeHtml(view.customer_address)}
                    </span>

                    <span class="mobile">
                        Mobile no.: ${escapeHtml(view.customer_mobile)}
                    </span>

                </div>

            </div>

        </section>

        <!-- Vehicle Details -->
        <section class="vehicle-details">

            <div class="detail-row">

                <span class="label">Chassis Number</span>
                <span>:</span>

                <strong class="value">
                    ${escapeHtml(view.chassis_no)}
                </strong>

            </div>

            <div class="detail-row">

                <span class="label">Model</span>
                <span>:</span>

                <strong class="value">
                    ${escapeHtml(view.vehicle_model)}
                </strong>

            </div>

            ${view.delivery_required_display ? `
                <div class="detail-row">

                    <span class="label">
                        Customer-required delivery date and time
                    </span>

                    <span>:</span>

                    <span class="value">
                        ${escapeHtml(view.delivery_required_display)}
                    </span>

                </div>
            ` : ""}

        </section>

        <!-- Signatures -->
        <footer class="signatures">

            <span>Manager Signature</span>

            <span>Accountant Signature</span>

            <span>Customer Signature</span>

        </footer>

    </main>
</body>
</html>`;
}