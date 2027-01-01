/**
 * Email is turned off for this app: nothing is sent and the email screens are hidden.
 * Set NEXT_PUBLIC_EMAIL_ENABLED=true at build time to turn it back on.
 */
export const EMAIL_ON = process.env.NEXT_PUBLIC_EMAIL_ENABLED === "true";
