import Passwordless from "supertokens-node/recipe/passwordless/index.js";
import { sendInviteEmail } from "./mailer.service.js";

// Emails a one-time sign-in link. The link goes only to that inbox: never return it to the person inviting.
export const sendLoginLink = async (email) => {
  await Passwordless.signInUp({ tenantId: "public", email });
  const link = await Passwordless.createMagicLink({ tenantId: "public", email });
  await sendInviteEmail(email, link);
};
