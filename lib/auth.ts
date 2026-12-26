import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

const SECRET = process.env.JWT_SECRET || "dev-only-twiggy-genie-secret-change-in-production";

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function signToken(userId: string): string {
  return jwt.sign({ sub: userId }, SECRET, { expiresIn: "7d" });
}

export function verifyToken(token: string): string | null {
  try {
    const payload = jwt.verify(token, SECRET) as jwt.JwtPayload;
    return typeof payload.sub === "string" ? payload.sub : null;
  } catch {
    return null;
  }
}

/** Extract bearer token from a Request / Headers-like object. Returns userId or throws 401. */
export function requireUser(req: Request | { headers: Headers }): string {
  const header = req.headers.get("authorization") || req.headers.get("Authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const userId = match ? verifyToken(match[1].trim()) : null;
  if (!userId) {
    const err = new Error("Unauthorized: missing or invalid bearer token") as Error & {
      code: string;
      status: number;
    };
    err.code = "UNAUTHORIZED";
    err.status = 401;
    throw err;
  }
  return userId;
}

/** Non-throwing variant for routes that shape their own 401 response. */
export function optionalUser(req: Request | { headers: Headers }): string | null {
  try {
    return requireUser(req);
  } catch {
    return null;
  }
}
