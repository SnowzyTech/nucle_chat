import crypto from "node:crypto";

export type SocketClaims = { userId: string; exp: number };

/**
 * Verify a connect token minted by the Next app (`lib/chat/socket.ts`).
 * Format: `base64url(payload).base64url(hmacSha256(payload, secret))`.
 * Returns the claims, or null if the signature is bad / token is expired.
 *
 * Must stay byte-for-byte compatible with the minting side.
 */
export function verifySocketToken(token: string, secret: string): SocketClaims | null {
  const dot = token.indexOf(".");
  if (dot < 0) return null;

  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);

  const expected = crypto.createHmac("sha256", secret).update(payloadB64).digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(sigB64, "base64url");
  } catch {
    return null;
  }
  if (expected.length !== provided.length) return null;
  if (!crypto.timingSafeEqual(expected, provided)) return null;

  try {
    const claims = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8")
    ) as SocketClaims;
    if (!claims.userId || typeof claims.exp !== "number") return null;
    if (Date.now() / 1000 > claims.exp) return null;
    return claims;
  } catch {
    return null;
  }
}
