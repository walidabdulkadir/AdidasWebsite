import { db } from "../../../../db/postgres.js";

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

// Success messages
const SUCCESS_MESSAGES = {
  email_verification: "Email verified successfully",
  google_link: "Email verified for Google account linking",
  password_reset: "Code verified. You can now reset your password",
};

// Validate OTP secret
function validateOTPSecret() {
  if (!process.env.OTP_SECRET) {
    throw new Error("OTP_SECRET is missing");
  }
}

// Validate OTP purpose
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

  const client = await db.connect();

  let otp;
  let user;

  try {
    await client.query("BEGIN");

    // Lock the user to prevent concurrent OTP requests.
    const usersResult = await client.query(
      `SELECT user_id, first_name, email
       FROM users
       WHERE user_id = $1
       FOR UPDATE`,
      [userId],
    );

    if (usersResult.rows.length === 0) {
      throw new Error("User not found");
    }

    user = usersResult.rows[0];

    // Check the OTP resend cooldown.
    const recentOTPResult = await client.query(
      `SELECT otp_id
       FROM email_otp
       WHERE user_id = $1
         AND purpose = $2
         AND created_at > (
           CURRENT_TIMESTAMP - ($3 * INTERVAL '1 second')
         )
       ORDER BY created_at DESC, otp_id DESC
       LIMIT 1`,
      [userId, purpose, OTP_RESEND_SECONDS],
    );

    if (recentOTPResult.rows.length > 0) {
      throw new Error(
        `Please wait ${OTP_RESEND_SECONDS} seconds before requesting another code`,
      );
    }

    // Invalidate previous unused OTPs.
    await client.query(
      `UPDATE email_otp
       SET invalidated_at = CURRENT_TIMESTAMP
       WHERE user_id = $1
         AND purpose = $2
         AND consumed_at IS NULL
         AND invalidated_at IS NULL`,
      [userId, purpose],
    );

    // Generate a new OTP.
    otp = generateOTP();

    // Hash the OTP before storing it.
    const codeHash = hashOTP(userId, purpose, otp);

    // Store the hashed OTP in PostgreSQL.
    await client.query(
      `INSERT INTO email_otp (
         user_id,
         code_hash,
         purpose,
         expires_at
       )
       VALUES (
         $1,
         $2,
         $3,
         CURRENT_TIMESTAMP + ($4 * INTERVAL '1 minute')
       )`,
      [userId, codeHash, purpose, OTP_EXPIRY_MINUTES],
    );

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  // Send the OTP after committing the database transaction.
  try {
    await sendOTPEmail(user.email, user.first_name, otp);
  } catch (error) {
    console.error("OTP email delivery error:", error);

    // Keep the OTP valid because email delivery may be delayed.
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

  const client = await db.connect();

  try {
    await client.query("BEGIN");

    // Lock the user during verification.
    const usersResult = await client.query(
      `SELECT user_id
       FROM users
       WHERE user_id = $1
       FOR UPDATE`,
      [userId],
    );

    if (usersResult.rows.length === 0) {
      await client.query("ROLLBACK");

      return {
        success: false,
        message: "Invalid or expired verification code",
      };
    }

    // Find the latest active OTP.
    const recordsResult = await client.query(
      `SELECT otp_id, code_hash, attempts
       FROM email_otp
       WHERE user_id = $1
         AND purpose = $2
         AND consumed_at IS NULL
         AND invalidated_at IS NULL
         AND expires_at > CURRENT_TIMESTAMP
       ORDER BY otp_id DESC
       LIMIT 1
       FOR UPDATE`,
      [userId, purpose],
    );

    if (recordsResult.rows.length === 0) {
      await client.query("ROLLBACK");

      return {
        success: false,
        message: "Invalid or expired verification code",
      };
    }

    const record = recordsResult.rows[0];

    // Convert PostgreSQL SMALLINT value to a JavaScript number.
    const attempts = Number(record.attempts);

    // Check maximum verification attempts.
    if (attempts >= MAX_OTP_ATTEMPTS) {
      await client.query(
        `UPDATE email_otp
         SET invalidated_at = CURRENT_TIMESTAMP
         WHERE otp_id = $1`,
        [record.otp_id],
      );

      await client.query("COMMIT");

      return {
        success: false,
        message: "Too many attempts. Request a new code.",
      };
    }

    // Compare the submitted OTP with the stored hash.
    const isValid = compareOTP(userId, purpose, String(otp), record.code_hash);

    // Handle an incorrect OTP.
    if (!isValid) {
      const nextAttempts = attempts + 1;

      await client.query(
        `UPDATE email_otp
         SET attempts = $1,
             invalidated_at = CASE
               WHEN $1 >= $2
               THEN CURRENT_TIMESTAMP
               ELSE invalidated_at
             END
         WHERE otp_id = $3`,
        [nextAttempts, MAX_OTP_ATTEMPTS, record.otp_id],
      );

      await client.query("COMMIT");

      return {
        success: false,
        message:
          nextAttempts >= MAX_OTP_ATTEMPTS
            ? "Too many attempts. Request a new code."
            : "Incorrect verification code",
      };
    }

    // Mark the OTP as consumed.
    await client.query(
      `UPDATE email_otp
       SET consumed_at = CURRENT_TIMESTAMP
       WHERE otp_id = $1`,
      [record.otp_id],
    );

    // Verify the user's email address.
    if (purpose === "email_verification") {
      await client.query(
        `UPDATE users
         SET email_verified = TRUE
         WHERE user_id = $1`,
        [userId],
      );
    }

    await client.query("COMMIT");

    return {
      success: true,
      message: SUCCESS_MESSAGES[purpose],
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
