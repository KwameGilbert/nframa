import { compare, hash } from "bcryptjs";
import { constants } from "../config/constants/index.js";

// The salt is embedded in the hash string, so users.passwordSalt goes unused.
export function hashPassword(password: string): Promise<string> {
  return hash(password, constants.auth.BCRYPT_ROUNDS);
}

export function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
  return compare(password, passwordHash);
}
