import express from "express";
import cors from "cors";
import assistantRoutes from "./routes/assistant.routes.js";
import { errorHandler } from "./middlewares/error.middleware.js";

const app = express();

// Trust the first proxy hop (API Gateway)
app.set("trust proxy", 1);

app.use(cors());
app.use(express.json({ limit: "16kb" }));

// Set a 30-second response timeout for all routes
app.use((_req, res, next) => {
  res.setTimeout(30000, () => {
    if (!res.headersSent) {
      res.status(504).json({
        success: false,
        message: "Request timed out. Please try again.",
      });
    }
  });
  next();
});

// Health check
app.get("/health", (_req, res) => {
  res.status(200).json({
    status: "UP",
    service: "ai-assistant-service",
    timestamp: new Date().toISOString(),
  });
});

app.use("/api/assistant", assistantRoutes);

// Global error handler (must be last)
app.use(errorHandler);

export default app;
