import { db } from "../../../../db/config.js";

import { generateOTP, hashOTP, compareOTP } from "../../../utils/otp.js";

import { sendOTPEmail } from "../../../services/email.service.js";

// OTP security configuration
const OTP_EXPIRY_MINUTES = 10;
const OTP_RESEND_SECONDS = 60;
const MAX_OTP_ATTEMPTS = 5;

// Supported OTP purposes
const ALLOWED_PURPOSES = [
  "email_verification",
  "google_link",
  "password_reset",
];

// Success messages for each purpose
const SUCCESS_MESSAGES = {
  email_verification: "Email verified successfully",
  google_link: "Email verified for Google account linking",
  password_reset: "Code verified. You can now reset your password",
};

// Check OTP secret
function validateOTPSecret() {
  if (!process.env.OTP_SECRET) {
    throw new Error("OTP_SECRET is missing");
  }
}

// Check OTP purpose
function validatePurpose(purpose) {
  if (!ALLOWED_PURPOSES.includes(purpose)) {
    throw new Error("Invalid OTP purpose");
  }
}

/**
 * Generate and send an OTP to the user's email.
 */
export async function issueOTP({ userId, purpose = "email_verification" }) {
  validateOTPSecret();
  validatePurpose(purpose);

  const connection = await db.getConnection();

  let otp;
  let user;

  try {
    await connection.beginTransaction();

    // Lock the user to prevent concurrent OTP requests.
    const [users] = await connection.execute(
      `SELECT user_id, first_name, email
       FROM users
       WHERE user_id = ?
       FOR UPDATE`,
      [userId],
    );

    if (users.length === 0) {
      throw new Error("User not found");
    }

    user = users[0];

    // Check whether the user recently requested an OTP.
    const [recentOTP] = await connection.execute(
      `SELECT otp_id
       FROM email_otp
       WHERE user_id = ?
         AND purpose = ?
         AND created_at > DATE_SUB(
           UTC_TIMESTAMP(),
           INTERVAL ? SECOND
         )
       ORDER BY created_at DESC, otp_id DESC
       LIMIT 1`,
      [userId, purpose, OTP_RESEND_SECONDS],
    );

    if (recentOTP.length > 0) {
      throw new Error(
        `Please wait ${OTP_RESEND_SECONDS} seconds before requesting another code`,
      );
    }

    // Invalidate previous unused OTPs.
    await connection.execute(
      `UPDATE email_otp
       SET invalidated_at = UTC_TIMESTAMP()
       WHERE user_id = ?
         AND purpose = ?
         AND consumed_at IS NULL
         AND invalidated_at IS NULL`,
      [userId, purpose],
    );

    // Generate a new OTP.
    otp = generateOTP();

    // Hash the OTP before storing it.
    const codeHash = hashOTP(userId, purpose, otp);

    // Save the hashed OTP in MySQL.
    await connection.execute(
      `INSERT INTO email_otp (
         user_id,
         code_hash,
         purpose,
         created_at,
         expires_at
       )
       VALUES (
         ?, ?, ?,
         UTC_TIMESTAMP(),
         DATE_ADD(
           UTC_TIMESTAMP(),
           INTERVAL ? MINUTE
         )
       )`,
      [userId, codeHash, purpose, OTP_EXPIRY_MINUTES],
    );

    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }

  // Send the OTP after the database transaction.
  try {
    await sendOTPEmail(user.email, user.first_name, otp);
  } catch (error) {
    console.error("OTP email delivery error:", error);

    /*
      Do not delete or automatically invalidate the OTP here.

      An email request can time out even when Brevo has
      successfully accepted the email.

      Keeping the OTP valid avoids rejecting a code that
      the user might actually receive.

      The existing 60-second cooldown prevents immediate
      repeated requests. A subsequent OTP request will
      invalidate this OTP.
    */

    throw new Error(
      "Email delivery could not be confirmed. The code may still arrive. If it does not, request a new code after 60 seconds.",
    );
  }

  return {
    success: true,
    message: "Verification code sent successfully",
  };
}

/**
 * Verify the OTP submitted by the user.
 */
export async function verifyOTP({
  userId,
  otp,
  purpose = "email_verification",
}) {
  validateOTPSecret();
  validatePurpose(purpose);

  // Validate the six-digit OTP format.
  if (!/^\d{6}$/.test(String(otp))) {
    return {
      success: false,
      message: "Invalid verification code",
    };
  }

  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    // Lock the user during verification.
    const [users] = await connection.execute(
      `SELECT user_id
       FROM users
       WHERE user_id = ?
       FOR UPDATE`,
      [userId],
    );

    if (users.length === 0) {
      await connection.rollback();

      return {
        success: false,
        message: "Invalid or expired verification code",
      };
    }

    // Find the latest active OTP.
    const [records] = await connection.execute(
      `SELECT otp_id, code_hash, attempts
       FROM email_otp
       WHERE user_id = ?
         AND purpose = ?
         AND consumed_at IS NULL
         AND invalidated_at IS NULL
         AND expires_at > UTC_TIMESTAMP()
       ORDER BY otp_id DESC
       LIMIT 1
       FOR UPDATE`,
      [userId, purpose],
    );

    if (records.length === 0) {
      await connection.rollback();

      return {
        success: false,
        message: "Invalid or expired verification code",
      };
    }

    const record = records[0];

    // Check maximum verification attempts.
    if (record.attempts >= MAX_OTP_ATTEMPTS) {
      await connection.execute(
        `UPDATE email_otp
         SET invalidated_at = UTC_TIMESTAMP()
         WHERE otp_id = ?`,
        [record.otp_id],
      );

      await connection.commit();

      return {
        success: false,
        message: "Too many attempts. Request a new code.",
      };
    }

    // Compare the submitted OTP with the stored hash.
    const isValid = compareOTP(userId, purpose, String(otp), record.code_hash);

    // Handle an incorrect OTP.
    if (!isValid) {
      const nextAttempts = record.attempts + 1;

      await connection.execute(
        `UPDATE email_otp
         SET attempts = ?,
             invalidated_at = CASE
               WHEN ? >= ?
               THEN UTC_TIMESTAMP()
               ELSE invalidated_at
             END
         WHERE otp_id = ?`,
        [nextAttempts, nextAttempts, MAX_OTP_ATTEMPTS, record.otp_id],
      );

      await connection.commit();

      return {
        success: false,
        message:
          nextAttempts >= MAX_OTP_ATTEMPTS
            ? "Too many attempts. Request a new code."
            : "Incorrect verification code",
      };
    }

    // Mark the OTP as consumed.
    await connection.execute(
      `UPDATE email_otp
       SET consumed_at = UTC_TIMESTAMP()
       WHERE otp_id = ?`,
      [record.otp_id],
    );

    // Verify the user's email address.
    if (purpose === "email_verification") {
      await connection.execute(
        `UPDATE users
         SET email_verified = TRUE
         WHERE user_id = ?`,
        [userId],
      );
    }

    await connection.commit();

    return {
      success: true,
      message: SUCCESS_MESSAGES[purpose],
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
