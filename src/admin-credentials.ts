import { randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import type { AdminConfig } from "./types.js";

// Version 1 uses the 32 MiB scrypt profile. Never take work factors from a request.
const SCRYPT_OPTIONS = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
export const PASSWORD_HASH_FORMAT = /^scrypt-v1\$([a-f0-9]{32})\$([a-f0-9]{64})$/;

/** Only called during first setup, startup migration or an explicit password change. */
export function secureAdminCredentials(admin: AdminConfig): AdminConfig {
    const { password, ...secured } = admin;
    if (password) {
        const salt = randomBytes(16);
        const key = scryptSync(password, salt, 32, SCRYPT_OPTIONS);
        secured.password_hash = ["scrypt-v1", salt.toString("hex"), key.toString("hex")].join("$");
        // Changing the password invalidates all previously issued cookies.
        secured.session_secret = randomBytes(32).toString("hex");
    } else if (secured.password_hash && !secured.session_secret) {
        secured.session_secret = randomBytes(32).toString("hex");
    }
    return secured;
}

export async function verifyAdminPassword(password: string, hash: string): Promise<boolean> {
    const parts = PASSWORD_HASH_FORMAT.exec(hash);
    if (!parts) return false;
    const expected = Buffer.from(parts[2], "hex");
    const actual = await new Promise<Buffer>((resolve, reject) => {
        scrypt(password, Buffer.from(parts[1], "hex"), expected.length, SCRYPT_OPTIONS,
            (err, key) => err ? reject(err) : resolve(key));
    });
    return timingSafeEqual(actual, expected);
}
