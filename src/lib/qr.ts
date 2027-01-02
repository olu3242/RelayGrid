import qrcode from "qrcode-generator";

/** What an authenticator app reads: the provider's own settings (SHA-1, 6 digits, 30 seconds), under our name. */
export const totpUri = (secret: string, email: string) =>
  `otpauth://totp/Ziplogistics:${encodeURIComponent(email)}?secret=${encodeURIComponent(secret)}&issuer=Ziplogistics&algorithm=SHA1&digits=6&period=30`;

/** The dark squares of a QR code as one SVG path, one unit per square. */
export function qrCode(text: string): { size: number; path: string } {
  const q = qrcode(0, "M"); q.addData(text); q.make();
  const size = q.getModuleCount(); let path = "";
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (q.isDark(y, x)) path += `M${x} ${y}h1v1h-1z`;
  return { size, path };
}
