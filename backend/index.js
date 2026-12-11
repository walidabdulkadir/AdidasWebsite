import "dotenv/config";

import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";

import { testConnection } from "./db/postgres.js";

import { sessionMiddleware } from "./src/config/session.config.js";

import { mainRouter } from "./src/api/routes.js";
import { errorHandler } from "./src/middleware/errorHandler.js";

const app = express();

const PORT = process.env.PORT || 5700;

const CLIENT_URL = (process.env.CLIENT_URL || "http://localhost:5173/").replace(
  /\/$/,
  "",
);

// Trust proxy in production.
if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

// Security middleware.
app.use(helmet());

// CORS configuration.
app.use(
  cors({
    origin: CLIENT_URL,
    credentials: true,
  }),
);

// Request body parsing.
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Rate limiting.
app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 100,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  }),
);

// PostgreSQL-backed Express sessions.
app.use(sessionMiddleware);

// Root endpoint.
app.get("/", (req, res) => {
  res.send("Authentication API is running");
});

// Health check.
app.get("/health", (req, res) => {
  res.json({
    success: true,
    message: "Server is running!",
    database: "PostgreSQL",
  });
});

// API routes.
app.use("/api", mainRouter);

// 404 handler.
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "Route not found",
  });
});

// Global error handler.
app.use(errorHandler);

// Start server.
const startServer = async () => {
  try {
    const connection = await testConnection();

    console.log("PostgreSQL connection established successfully.");
    console.log("Database:", connection.database);
    console.log("Username:", connection.username);

    app.listen(PORT, () => {
      console.log(`Server running at http://localhost:${PORT}`);
      console.log(`Health check: http://localhost:${PORT}/health`);
    });
  } catch (error) {
    console.error(
      "Failed to connect to PostgreSQL. Server not started.",
      error.message,
    );

    process.exit(1);
  }
};

startServer();
