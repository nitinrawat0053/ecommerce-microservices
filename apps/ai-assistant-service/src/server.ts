import { config } from "@packages/config";
import { logger } from "@packages/logger";
import app from "./app.js";

const PORT = Number(process.env.AI_ASSISTANT_SERVICE_PORT) || config.AI_ASSISTANT_SERVICE_PORT || 3008;

app.listen(PORT, () => {
  logger.info(`AI Assistant Service running on port ${PORT}`);

  const apiKey = process.env.GEMINI_API_KEY || config.GEMINI_API_KEY;
  if (!apiKey) {
    logger.error(
      "WARNING: GEMINI_API_KEY is not set. Chat requests will use safe fallback mode. " +
        "Get a free key at https://aistudio.google.com/app/apikey"
    );
  }
});
