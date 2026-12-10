export function errorHandler(error, req, res, next) {
  // Let Express handle errors if the response has already started.
  if (res.headersSent) {
    return next(error);
  }

  // Log the actual error on the backend.
  console.error("Application Error:", {
    message: error.message,
    code: error.code,
    path: req.originalUrl,
    method: req.method,
  });

  const statusCode = error.statusCode || 500;

  return res.status(statusCode).json({
    success: false,
    code: error.code || "INTERNAL_SERVER_ERROR",
    message:
      statusCode >= 500
        ? "An unexpected error occurred. Please try again later."
        : error.message,
    ...(error.details ? { errors: error.details } : {}),
  });
}
