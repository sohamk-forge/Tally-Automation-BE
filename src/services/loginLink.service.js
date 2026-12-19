import Passwordless from "supertokens-node/recipe/passwordless/index.js";
import { sendInviteEmail, sendSetPasswordEmail } from "./mailer.service.js";

// The link goes only to that inbox: never return it to the person asking for it.
const createLink = async (email, frontendOrigin) => {
  await Passwordless.signInUp({ tenantId: "public", email });
  return Passwordless.createMagicLink({ tenantId: "public", email, userContext: { frontendOrigin } });
};

// Emails a one-time sign-in link.
export const sendLoginLink = async (email) => {
  await sendInviteEmail(email, await createLink(email));
};

// The same kind of link, worded for setting a password. `purpose` only changes what the link page says.
export const sendSetPasswordLink = async (email, frontendOrigin) => {
  const link = await createLink(email, frontendOrigin);
  await sendSetPasswordEmail(email, link.replace("#", "&purpose=password#"));
};
