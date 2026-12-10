export function requireAuth(req, res, next) {
  // Check whether a session exists.
  if (!req.session || !req.session.userId) {
    return res.status(401).json({
      success: false,
      code: "UNAUTHENTICATED",
      message: "Please log in to access this resource.",
    });
  }

  // Ensure the session user ID is valid.
  const userId = Number(req.session.userId);

  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(401).json({
      success: false,
      code: "INVALID_SESSION",
      message: "Your session is invalid. Please log in again.",
    });
  }

  next();
}
