import "dotenv/config";

import mysql from "mysql2/promise";

// Shared connection settings for the app database and session store.
export const dbConfig = {
  host: process.env.DB_HOST || "localhost",
  user: process.env.DB_USER || "adidas_admin",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "adidas website",
};

// Database connection pool
export const db = mysql.createPool({
  ...dbConfig,
  waitForConnections: true,
  connectionLimit: 10,
});

// Function to ensure that SQL parameters are provided and valid
const ensureParams = (params) => {
  if (params === undefined || params === null) {
    throw new Error("SQL parameters are required");
  }
  const isArray = Array.isArray(params);
  const isObject = !isArray && typeof params === "object";
  if (!isArray && !isObject) {
    throw new Error("SQL parameters must be an array or object");
  }
};

// Function to safely execute SQL queries with parameters
export const safeExecute = async (sql, params) => {
  if (typeof sql !== "string" || sql.trim().length === 0) {
    throw new Error("SQL query must be a non-empty string");
  }
  ensureParams(params);
  const [result] = await db.execute(sql, params);
  return result;
};
