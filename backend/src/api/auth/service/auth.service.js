import { db } from "../../../../db/postgres.js";
import bcrypt from "bcryptjs";
import { issueOTP, verifyOTP } from "./otp.service.js";
import { OAuth2Client } from "google-auth-library";

const SALT_ROUNDS = 12;

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

// =====================================================
// HELPER FUNCTIONS
// =====================================================

function createAuthError(message, statusCode, code) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function validateEmail(email) {
  return (
    typeof email === "string" &&
    email.trim().length <= 320 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
  );
}

function validatePassword(password) {
  return (
    typeof password === "string" &&
    password.length >= 8 &&
    Buffer.byteLength(password, "utf8") <= 72
  );
}

function isValidUserId(userId) {
  return Number.isSafeInteger(Number(userId)) && Number(userId) > 0;
}

function formatUser(user) {
  return {
    userId: user.user_id,
    firstName: user.first_name,
    lastName: user.last_name,
    email: user.email,
    profilePicture: user.profile_picture,
    authProvider: user.auth_provider,
    emailVerified: Boolean(user.email_verified),
    ...(user.created_at ? { createdAt: user.created_at } : {}),
  };
}

// =====================================================
// GOOGLE TOKEN VERIFICATION
// =====================================================

async function verifyGoogleToken(idToken) {
  if (typeof idToken !== "string" || !idToken.trim()) {
    throw createAuthError(
      "Google credential is required.",
      400,
      "GOOGLE_CREDENTIAL_REQUIRED",
    );
  }

  if (!process.env.GOOGLE_CLIENT_ID) {
    throw createAuthError(
      "Google authentication is not configured on the server.",
      500,
      "GOOGLE_NOT_CONFIGURED",
    );
  }

  let ticket;

  try {
    ticket = await googleClient.verifyIdToken({
      idToken,
      audience: process.env.GOOGLE_CLIENT_ID,
    });
  } catch {
    throw createAuthError(
      "Invalid or expired Google credential.",
      401,
      "INVALID_GOOGLE_TOKEN",
    );
  }

  const payload = ticket.getPayload();

  if (
    !payload ||
    !payload.sub ||
    !payload.email ||
    payload.email_verified !== true
  ) {
    throw createAuthError(
      "Google account must have a verified email address.",
      401,
      "GOOGLE_EMAIL_NOT_VERIFIED",
    );
  }

  return {
    googleId: payload.sub,
    email: payload.email.trim().toLowerCase(),
    firstName: payload.given_name || "Google",
    lastName: payload.family_name || "User",
    profilePicture: payload.picture || null,
  };
}

// =====================================================
// 1. REGISTER USER
// =====================================================

export async function registerUser({
  firstName,
  lastName,
  email,
  password,
} = {}) {
  if (
    typeof firstName !== "string" ||
    typeof lastName !== "string" ||
    !validateEmail(email) ||
    typeof password !== "string" ||
    !firstName.trim() ||
    !lastName.trim() ||
    !password
  ) {
    throw createAuthError(
      "All registration fields are required and must be valid.",
      400,
      "MISSING_OR_INVALID_FIELDS",
    );
  }

  firstName = firstName.trim();
  lastName = lastName.trim();
  email = email.trim().toLowerCase();

  if (firstName.length > 50 || lastName.length > 50) {
    throw createAuthError(
      "First name and last name must not exceed 50 characters.",
      400,
      "INVALID_NAME",
    );
  }

  if (!validatePassword(password)) {
    throw createAuthError(
      "Password must be at least 8 characters and no more than 72 bytes.",
      400,
      "INVALID_PASSWORD",
    );
  }

  const hashedPassword = await bcrypt.hash(password, SALT_ROUNDS);

  let userId;

  try {
    const result = await db.query(
      `INSERT INTO users (
        first_name,
        last_name,
        email,
        password,
        auth_provider,
        email_verified
      )
      VALUES ($1, $2, $3, $4, 'local', FALSE)
      RETURNING user_id`,
      [firstName, lastName, email, hashedPassword],
    );

    userId = result.rows[0].user_id;
  } catch (error) {
    if (error.code === "23505") {
      throw createAuthError(
        "An account with this email already exists.",
        409,
        "EMAIL_ALREADY_EXISTS",
      );
    }

    throw error;
  }

  try {
    await issueOTP({
      userId,
      purpose: "email_verification",
    });
  } catch (error) {
    const deliveryError = createAuthError(
      "Your account was created, but email delivery could not be confirmed. Please request another verification code.",
      503,
      "OTP_ISSUE_FAILED",
    );

    deliveryError.userId = userId;
    deliveryError.accountCreated = true;

    throw deliveryError;
  }

  return {
    success: true,
    userId,
    email,
    pendingVerification: true,
    emailDeliveryConfirmed: true,
    message:
      "Registration successful. Check your email for the verification code.",
  };
}

// =====================================================
// 2. VERIFY USER EMAIL
// =====================================================

export async function verifyUserEmail({ userId, otp } = {}) {
  if (!isValidUserId(userId)) {
    throw createAuthError(
      "A valid user ID is required.",
      400,
      "INVALID_USER_ID",
    );
  }

  if (typeof otp !== "string" || !/^\d{6}$/.test(otp)) {
    throw createAuthError(
      "Please enter a valid six-digit verification code.",
      400,
      "INVALID_OTP_FORMAT",
    );
  }

  const result = await verifyOTP({
    userId: Number(userId),
    otp,
    purpose: "email_verification",
  });

  if (!result.success) {
    return {
      success: false,
      message: result.message || "OTP verification failed.",
    };
  }

  return {
    success: true,
    userId: Number(userId),
    message: "Your email has been verified successfully.",
  };
}

// =====================================================
// 3. RESEND VERIFICATION OTP
// =====================================================

export async function resendVerificationOTP({ email } = {}) {
  if (!validateEmail(email)) {
    throw createAuthError(
      "Please provide a valid email address.",
      400,
      "INVALID_EMAIL",
    );
  }

  email = email.trim().toLowerCase();

  const result = await db.query(
    `SELECT user_id, email_verified
     FROM users
     WHERE email = $1
     LIMIT 1`,
    [email],
  );

  if (result.rows.length === 0 || result.rows[0].email_verified) {
    return {
      success: true,
      message: "If this account requires verification, a code will be sent.",
    };
  }

  // Keep account information private.
  try {
    await issueOTP({
      userId: result.rows[0].user_id,
      purpose: "email_verification",
    });
  } catch (error) {
    console.error("Resend verification OTP failed:", error.message);
  }

  return {
    success: true,
    message: "If this account requires verification, a code will be sent.",
  };
}

// =====================================================
// 4. LOGIN USER
// =====================================================

export async function loginUser({ email, password } = {}) {
  if (!validateEmail(email) || typeof password !== "string" || !password) {
    throw createAuthError(
      "Email and password are required.",
      400,
      "MISSING_CREDENTIALS",
    );
  }

  email = email.trim().toLowerCase();

  const result = await db.query(
    `SELECT
      user_id,
      first_name,
      last_name,
      email,
      password,
      profile_picture,
      auth_provider,
      email_verified,
      created_at
     FROM users
     WHERE email = $1
     LIMIT 1`,
    [email],
  );

  const user = result.rows[0];

  if (!user || !user.password) {
    throw createAuthError(
      "Invalid email or password.",
      401,
      "INVALID_CREDENTIALS",
    );
  }

  const passwordMatches = await bcrypt.compare(password, user.password);

  if (!passwordMatches) {
    throw createAuthError(
      "Invalid email or password.",
      401,
      "INVALID_CREDENTIALS",
    );
  }

  if (!user.email_verified) {
    return {
      success: false,
      pendingVerification: true,
      userId: user.user_id,
      message: "Please verify your email before logging in.",
    };
  }

  return {
    success: true,
    user: formatUser(user),
    message: "Login successful.",
  };
}

// =====================================================
// 5. GET USER BY ID
// =====================================================

export async function getUserById(userId) {
  if (!isValidUserId(userId)) {
    throw createAuthError("Invalid user ID.", 400, "INVALID_USER_ID");
  }

  const result = await db.query(
    `SELECT
      user_id,
      first_name,
      last_name,
      email,
      profile_picture,
      auth_provider,
      email_verified,
      created_at
     FROM users
     WHERE user_id = $1
     LIMIT 1`,
    [Number(userId)],
  );

  if (result.rows.length === 0) {
    return null;
  }

  return formatUser(result.rows[0]);
}

// =====================================================
// 6. GOOGLE LOGIN / REGISTRATION
// =====================================================

export async function googleLogin({ idToken } = {}) {
  const googleUser = await verifyGoogleToken(idToken);

  // Check for an existing Google account.
  const googleResult = await db.query(
    `SELECT
      user_id,
      first_name,
      last_name,
      email,
      profile_picture,
      auth_provider,
      email_verified,
      created_at
     FROM users
     WHERE google_id = $1
     LIMIT 1`,
    [googleUser.googleId],
  );

  if (googleResult.rows.length > 0) {
    return {
      success: true,
      user: formatUser(googleResult.rows[0]),
      message: "Google login successful.",
    };
  }

  // Prevent duplicate accounts by email.
  const existingResult = await db.query(
    `SELECT user_id
     FROM users
     WHERE email = $1
     LIMIT 1`,
    [googleUser.email],
  );

  if (existingResult.rows.length > 0) {
    throw createAuthError(
      "An account already exists with this email. Log in using your existing method and link Google from your account settings.",
      409,
      "GOOGLE_LINK_REQUIRED",
    );
  }

  try {
    const result = await db.query(
      `INSERT INTO users (
        first_name,
        last_name,
        email,
        password,
        google_id,
        profile_picture,
        auth_provider,
        email_verified
      )
      VALUES ($1, $2, $3, NULL, $4, $5, 'google', TRUE)
      RETURNING
        user_id,
        first_name,
        last_name,
        email,
        profile_picture,
        auth_provider,
        email_verified,
        created_at`,
      [
        googleUser.firstName,
        googleUser.lastName,
        googleUser.email,
        googleUser.googleId,
        googleUser.profilePicture,
      ],
    );

    return {
      success: true,
      user: formatUser(result.rows[0]),
      message: "Google registration successful.",
    };
  } catch (error) {
    if (error.code === "23505") {
      throw createAuthError(
        "This Google account or email is already registered. Please try logging in again.",
        409,
        "GOOGLE_ACCOUNT_ALREADY_EXISTS",
      );
    }

    throw error;
  }
}

// =====================================================
// 7. REQUEST GOOGLE ACCOUNT LINK
// =====================================================

export async function requestGoogleLink({ userId, idToken } = {}) {
  if (!isValidUserId(userId)) {
    throw createAuthError("Invalid user ID.", 400, "INVALID_USER_ID");
  }

  const googleUser = await verifyGoogleToken(idToken);

  const result = await db.query(
    `SELECT user_id, email, password, google_id
     FROM users
     WHERE user_id = $1
     LIMIT 1`,
    [Number(userId)],
  );

  if (result.rows.length === 0 || !result.rows[0].password) {
    throw createAuthError(
      "A valid existing local account is required.",
      404,
      "LOCAL_ACCOUNT_NOT_FOUND",
    );
  }

  const user = result.rows[0];

  if (user.email !== googleUser.email) {
    throw createAuthError(
      "The Google email must match your existing account email.",
      400,
      "GOOGLE_EMAIL_MISMATCH",
    );
  }

  if (user.google_id === googleUser.googleId) {
    throw createAuthError(
      "This Google account is already linked.",
      409,
      "GOOGLE_ALREADY_LINKED",
    );
  }

  const linkedResult = await db.query(
    `SELECT user_id
     FROM users
     WHERE google_id = $1
     LIMIT 1`,
    [googleUser.googleId],
  );

  if (linkedResult.rows.length > 0) {
    throw createAuthError(
      "This Google account is already connected to another account.",
      409,
      "GOOGLE_ACCOUNT_IN_USE",
    );
  }

  await issueOTP({
    userId: Number(userId),
    purpose: "google_link",
  });

  return {
    success: true,
    message: "A confirmation code has been sent to your account email.",
  };
}

// =====================================================
// 8. CONFIRM GOOGLE ACCOUNT LINK
// =====================================================

export async function confirmGoogleLink({ userId, idToken, otp } = {}) {
  if (!isValidUserId(userId)) {
    throw createAuthError("Invalid user ID.", 400, "INVALID_USER_ID");
  }

  if (typeof otp !== "string" || !/^\d{6}$/.test(otp)) {
    throw createAuthError(
      "Enter a valid six-digit verification code.",
      400,
      "INVALID_OTP_FORMAT",
    );
  }

  const googleUser = await verifyGoogleToken(idToken);

  const result = await db.query(
    `SELECT user_id, email, password, google_id
     FROM users
     WHERE user_id = $1
     LIMIT 1`,
    [Number(userId)],
  );

  if (result.rows.length === 0 || !result.rows[0].password) {
    throw createAuthError(
      "A valid existing local account is required.",
      404,
      "LOCAL_ACCOUNT_NOT_FOUND",
    );
  }

  const user = result.rows[0];

  if (user.email !== googleUser.email) {
    throw createAuthError(
      "The Google email must match your existing account email.",
      400,
      "GOOGLE_EMAIL_MISMATCH",
    );
  }

  if (user.google_id) {
    throw createAuthError(
      "A Google account is already linked.",
      409,
      "GOOGLE_ALREADY_LINKED",
    );
  }

  // Verify Google ID is not linked to another account.
  const linkedResult = await db.query(
    `SELECT user_id
     FROM users
     WHERE google_id = $1
     LIMIT 1`,
    [googleUser.googleId],
  );

  if (linkedResult.rows.length > 0) {
    throw createAuthError(
      "This Google account is already connected to another account.",
      409,
      "GOOGLE_ACCOUNT_IN_USE",
    );
  }

  const verification = await verifyOTP({
    userId: Number(userId),
    otp,
    purpose: "google_link",
  });

  if (!verification.success) {
    throw createAuthError(
      verification.message || "Google linking verification failed.",
      400,
      "GOOGLE_LINK_OTP_FAILED",
    );
  }

  try {
    const updateResult = await db.query(
      `UPDATE users
       SET google_id = $1,
           auth_provider = 'both'
       WHERE user_id = $2
         AND google_id IS NULL
         AND password IS NOT NULL`,
      [googleUser.googleId, Number(userId)],
    );

    if (updateResult.rowCount !== 1) {
      throw createAuthError(
        "The account could not be linked. Please try again.",
        409,
        "GOOGLE_LINK_CONFLICT",
      );
    }
  } catch (error) {
    if (error.code === "23505") {
      throw createAuthError(
        "This Google account is already connected to another account.",
        409,
        "GOOGLE_ACCOUNT_IN_USE",
      );
    }

    throw error;
  }

  return {
    success: true,
    message: "Your Google account has been linked successfully.",
  };
}

// =====================================================
// 9. FORGOT PASSWORD
// =====================================================

export async function forgotPassword({ email } = {}) {
  if (!validateEmail(email)) {
    throw createAuthError(
      "Please provide a valid email address.",
      400,
      "INVALID_EMAIL",
    );
  }

  email = email.trim().toLowerCase();

  const result = await db.query(
    `SELECT user_id
     FROM users
     WHERE email = $1
     LIMIT 1`,
    [email],
  );

  // Do not reveal whether the account exists.
  if (result.rows.length > 0) {
    try {
      await issueOTP({
        userId: result.rows[0].user_id,
        purpose: "password_reset",
      });
    } catch (error) {
      console.error("Password reset OTP request failed:", error.message);
    }
  }

  return {
    success: true,
    message:
      "If an account exists with this email, a password-reset code will be sent.",
  };
}

// 10. RESET PASSWORD
export async function resetPassword({ email, otp, newPassword } = {}) {
  if (!validateEmail(email)) {
    throw createAuthError(
      "Please provide a valid email address.",
      400,
      "INVALID_EMAIL",
    );
  }

  email = email.trim().toLowerCase();

  if (typeof otp !== "string" || !/^\d{6}$/.test(otp)) {
    throw createAuthError(
      "Enter a valid six-digit verification code.",
      400,
      "INVALID_OTP_FORMAT",
    );
  }

  if (!validatePassword(newPassword)) {
    throw createAuthError(
      "New password must be at least 8 characters and no more than 72 bytes.",
      400,
      "INVALID_PASSWORD",
    );
  }

  const result = await db.query(
    `SELECT user_id, google_id
     FROM users
     WHERE email = $1
     LIMIT 1`,
    [email],
  );

  if (result.rows.length === 0) {
    throw createAuthError(
      "Invalid or expired password-reset code.",
      400,
      "INVALID_RESET_CODE",
    );
  }

  const user = result.rows[0];

  const verification = await verifyOTP({
    userId: user.user_id,
    otp,
    purpose: "password_reset",
  });

  if (!verification.success) {
    throw createAuthError(
      verification.message || "Invalid or expired password-reset code.",
      400,
      "INVALID_RESET_CODE",
    );
  }

  const hashedPassword = await bcrypt.hash(newPassword, SALT_ROUNDS);

  // Google-only accounts now support both login methods.
  const newProvider = user.google_id ? "both" : "local";

  await db.query(
    `UPDATE users
     SET password = $1,
         auth_provider = $2,
         email_verified = TRUE
     WHERE user_id = $3`,
    [hashedPassword, newProvider, user.user_id],
  );

  // IMPORTANT:
  // Existing sessions will be invalidated after we migrate
  // and verify the PostgreSQL session store in Step 4.

  return {
    success: true,
    message: "Your password has been reset successfully.",
  };
}

// 11. LOGOUT USER
export async function logoutUser(session) {
  if (!session || typeof session.destroy !== "function") {
    throw createAuthError(
      "No active session was found.",
      401,
      "SESSION_NOT_FOUND",
    );
  }

  await new Promise((resolve, reject) => {
    session.destroy((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });

  return {
    success: true,
    message: "You have logged out successfully.",
  };
}
