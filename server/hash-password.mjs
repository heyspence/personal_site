// hash-password.mjs — print a scrypt hash for PERSONAL_PASSWORD_HASH.
//
// Usage:
//   PERSONAL_PASSWORD='...' node hash-password.mjs
//   node hash-password.mjs 'your-password'
//
// The output goes straight into server/.env, which is gitignored. Never paste
// the password itself into the repo.

import { hashPassword } from "./personal-auth.mjs";

const password = process.argv[2] || process.env.PERSONAL_PASSWORD;
if (!password) {
    console.error("Usage: node hash-password.mjs <password>  (or set PERSONAL_PASSWORD)");
    process.exit(1);
}

console.log(hashPassword(password));
