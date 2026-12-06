import express from "express";

export const authRouter = express.Router();

authRouter.post("/register", registerController);
authRouter.post("/login", loginController);
authRouter.post("/google", googleController);
authRouter.get("/me", meController);
authRouter.post("/logout", logoutController);
