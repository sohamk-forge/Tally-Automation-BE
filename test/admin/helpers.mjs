// Shared setup for the admin API tests: LOCAL database and SuperTokens core only, email switched off.
import "dotenv/config";

process.env.SMTP_USER = "";
process.env.SMTP_PASSWORD = "";
if (!["localhost", "127.0.0.1"].includes(process.env.DB_HOST || "127.0.0.1")) {
    throw new Error(`Admin tests run on a local database only (DB_HOST is ${process.env.DB_HOST})`);
}

// The app logs every request; keep the test report readable.
console.log = console.info = console.warn = () => {};

const { default: knexFactory } = await import("knex");
const { default: config } = await import("../../knexfile.js");
const { default: app } = await import("../../src/app.js");
const { default: pool } = await import("../../src/db/index.js");
const { seed, unseed } = await import("../../seeds/admin_dashboard_demo.js");

export { pool };

const { default: supertokens } = await import("supertokens-node");
const created = [];

export async function start() {
    const knex = knexFactory(config.development);
    await seed(knex);
    await knex.destroy();

    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;

    const call = async (method, path, { token, body, headers = {} } = {}) => {
        const response = await fetch(base + path, {
            method,
            headers: {
                "content-type": "application/json",
                "st-auth-mode": "header",
                ...(token ? { authorization: `Bearer ${token}` } : {}),
                ...headers
            },
            body: body && JSON.stringify(body)
        });
        const text = await response.text();
        let json;
        try { json = JSON.parse(text); } catch { json = { text }; }
        return { code: response.status, data: json.data, json, token: response.headers.get("st-access-token") };
    };

    // A real SuperTokens account, then the dashboard role set the same way an operator would.
    const signUp = async (name, role) => {
        const email = `qa.admin.${name}.${Date.now()}@example.test`;
        const password = `Qa1!${Math.random().toString(36).slice(2, 12)}`;
        const result = await call("POST", "/auth/signup", {
            headers: { rid: "emailpassword" },
            body: {
                formFields: [
                    { id: "email", value: email }, { id: "password", value: password },
                    { id: "first_name", value: "Qa" }, { id: "last_name", value: name }, { id: "phone", value: "9000000000" }
                ]
            }
        });
        created.push(email);
        if (result.json.status !== "OK") throw new Error(`sign up failed: ${JSON.stringify(result.json)}`);
        if (role) await pool.query("UPDATE app_test.users SET role = $1 WHERE email = $2", [role, email]);
        return { email, token: result.token };
    };

    const ids = Object.fromEntries(
        (await pool.query("SELECT id, name FROM app_test.companies WHERE name LIKE '% (demo)'")).rows
            .map((row) => [row.name.split(" ")[0].toLowerCase(), row.id])
    );

    const stop = async () => {
        server.close();
        for (const email of created) {
            for (const user of await supertokens.listUsersByAccountInfo("public", { email })) {
                await supertokens.deleteUser(user.id);
            }
        }
        await pool.query("DELETE FROM app_test.users WHERE email LIKE 'qa.admin.%@example.test'");
        const cleanup = knexFactory(config.development);
        await unseed(cleanup);
        await cleanup.destroy();
        await pool.end();
    };

    return { call, signUp, ids, stop };
}

export async function assertGuarded(assert, t, path) {
    assert.equal((await t.call("GET", path)).code, 401, "no session");
    const normal = await t.signUp("normal");
    assert.equal((await t.call("GET", path, { token: normal.token })).code, 403, "normal user");
}
