import dotenv from "dotenv";
import path from "path";

// Load the root .env file
dotenv.config({
  path: path.resolve(__dirname, "../../../.env"),
});

export const config = {
  NODE_ENV: process.env.NODE_ENV || "development",
  // NOTE: dotenv injects the raw string, so "false" is truthy in JS.
  // Parse explicitly to avoid mock mode leaking into production / dev.
  LOAD_TEST: process.env.LOAD_TEST?.toLowerCase() === "true",
  
  API_GATEWAY_PORT: Number(process.env.API_GATEWAY_PORT) || 3000,
  AUTH_SERVICE_PORT: Number(process.env.AUTH_SERVICE_PORT) || 3001,
  USER_SERVICE_PORT: Number(process.env.USER_SERVICE_PORT) || 3002,
  PRODUCT_SERVICE_PORT: Number(process.env.PRODUCT_SERVICE_PORT) || 3003,
  ORDER_SERVICE_PORT: Number(process.env.ORDER_SERVICE_PORT) || 3004,
  CART_SERVICE_PORT: Number(process.env.CART_SERVICE_PORT) || 3005,
  PAYMENT_SERVICE_PORT: Number(process.env.PAYMENT_SERVICE_PORT) || 3006,
  NOTIFICATION_SERVICE_PORT: Number(process.env.NOTIFICATION_SERVICE_PORT) || 3007,
  AI_ASSISTANT_SERVICE_PORT: Number(process.env.AI_ASSISTANT_SERVICE_PORT) || 3008,

  JWT_SECRET: process.env.JWT_SECRET || "",
  USER_SERVICE_URL: process.env.USER_SERVICE_URL || "http://localhost:3002",
  PRODUCT_SERVICE_URL: process.env.PRODUCT_SERVICE_URL || "http://localhost:3003",
  ORDER_SERVICE_URL: process.env.ORDER_SERVICE_URL || "http://localhost:3004",
  CART_SERVICE_URL: process.env.CART_SERVICE_URL || "http://localhost:3005",
  PAYMENT_SERVICE_URL: process.env.PAYMENT_SERVICE_URL || "http://localhost:3006",
  NOTIFICATION_SERVICE_URL: process.env.NOTIFICATION_SERVICE_URL || "http://localhost:3007",
  AI_ASSISTANT_SERVICE_URL: process.env.AI_ASSISTANT_SERVICE_URL || "http://localhost:3008",
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || "",
  GEMINI_MODEL: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  GEMINI_EXTRACTION_MODEL:
    process.env.GEMINI_EXTRACTION_MODEL || "gemini-2.5-flash",
  MONGODB_URI: process.env.MONGODB_URI || "",
  RABBITMQ_URL:process.env.RABBITMQ_URL || "",
  REDIS_URL: process.env.REDIS_URL || "",

  RESEND_API_KEY: process.env.RESEND_API_KEY || "",

  TWILIO_ACCOUNT_SID: process.env.TWILIO_ACCOUNT_SID! || "",
  TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN! || "",
  TWILIO_VERIFY_SERVICE_SID: process.env.TWILIO_VERIFY_SERVICE_SID! || "",
  TWILIO_PHONE_NUMBER: process.env.TWILIO_PHONE_NUMBER || "",

  RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID!,
  RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET!,
  RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET || "",

  CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME || "",
  CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY || "",
  CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET || "",

  // Super Admin config
  SUPER_ADMIN_EMAIL: process.env.SUPER_ADMIN_EMAIL || "admin@shopmicro.com",
  SUPER_ADMIN_PASSWORD: process.env.SUPER_ADMIN_PASSWORD || "SuperAdmin@123",
  SUPER_ADMIN_NAME: process.env.SUPER_ADMIN_NAME || "Super Admin",
  SUPER_ADMIN_PHONE: process.env.SUPER_ADMIN_PHONE || "+1234567890",
}