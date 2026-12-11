export function validate(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);

    if (!result.success) {
      const error = new Error("Request validation failed.");

      error.statusCode = 400;
      error.code = "VALIDATION_ERROR";
      error.details = result.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      }));

      return next(error);
    }

    // Replace the body with validated and normalized data.
    req.body = result.data;

    next();
  };
}
