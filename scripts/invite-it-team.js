/**
 * Run by us to set up a company and invite its IT Team person. Run again to resend the link.
 *
 *   node scripts/invite-it-team.js --name "Royal Enfield" --email it@example.com        (new company)
 *   node scripts/invite-it-team.js --company-id 12 --email it@example.com               (existing, or resend)
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import { initSupertokens } from "../src/config/supertokens.js";
import { inviteItTeam } from "../src/services/itTeam.service.js";
import { sendLoginLink } from "../src/services/loginLink.service.js";
import pool from "../src/db/index.js";

const { values } = parseArgs({
  options: { name: { type: "string" }, email: { type: "string" }, "company-id": { type: "string" } },
});

try {
  if (!values.email) throw new Error("--email is required");
  console.log(`Database: ${process.env.DB_HOST}/${process.env.DB_NAME}`);
  initSupertokens();
  const { company, invite } = await inviteItTeam({ companyId: values["company-id"], name: values.name, email: values.email });
  await sendLoginLink(invite.email);
  console.log(`IT Team invite sent to ${invite.email} for ${company.name} (company id ${company.id})`);
  await pool.end();
  process.exit(0);
} catch (err) {
  console.error(`Failed: ${err.message}`);
  process.exit(1);
}
