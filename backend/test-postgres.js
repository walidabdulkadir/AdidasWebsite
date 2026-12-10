import { db, testConnection } from "./db/postgres.js";

try {
  const result = await testConnection();

  console.log("PostgreSQL connected successfully!");
  console.log("Database:", result.database);
  console.log("Username:", result.username);
  console.log("Server time:", result.server_time);
} catch (error) {
  console.error("PostgreSQL connection failed:");
  console.error(error.message);
} finally {
  await db.end();
}
