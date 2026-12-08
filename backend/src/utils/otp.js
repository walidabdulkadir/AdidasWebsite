import crypto from "node:crypto";

export function generateOTP() {
  return crypto.randomInt(100000, 1000000).toString();
}

export function hashOTP(userId, purpose, otp) {
  return crypto
    .createHmac("sha256", process.env.OTP_SECRET)
    .update(`${userId}:${purpose}:${otp}`)
    .digest("hex");
}

export function compareOTP(userId, purpose, otp, storedHash) {
  const calculatedHash = hashOTP(userId, purpose, otp);

  const calculatedBuffer = Buffer.from(calculatedHash, "hex");
  const storedBuffer = Buffer.from(storedHash, "hex");

  if (calculatedBuffer.length !== storedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(calculatedBuffer, storedBuffer);
}
