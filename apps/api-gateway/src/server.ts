import { config } from "@packages/config";
import { logger } from "@packages/logger";
import app from "./app";

const PORT = config.API_GATEWAY_PORT;

app.listen(PORT, () => {
  logger.info(`API Gateway running on port ${PORT}`);
});