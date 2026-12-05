import axios from "axios";
import { config } from "@packages/config";
import type { ToolResult, UserSupportContext } from "../types/assistant.types.js";

const http = axios.create({ timeout: 5000 });

/**
 * Fetch safe support context for the authenticated customer from user-service
 * (name, verification state, and saved delivery addresses).
 * Never returns sensitive credentials.
 */
export async function getUserSupportContext(
  userId: string
): Promise<ToolResult<UserSupportContext>> {
  if (!userId || !userId.trim()) {
    return { success: false, error: "User authentication is required." };
  }

  const baseUrl = config.USER_SERVICE_URL || "http://localhost:3002";

  try {
    const [profileRes, addressesRes] = await Promise.allSettled([
      http.get(`${baseUrl}/api/users/profile`, {
        headers: { "x-user-id": userId },
      }),
      http.get(`${baseUrl}/api/users/addresses`, {
        headers: { "x-user-id": userId },
      }),
    ]);

    const profile =
      profileRes.status === "fulfilled" ? profileRes.value.data?.data : null;
    const rawAddresses =
      addressesRes.status === "fulfilled"
        ? addressesRes.value.data?.data ?? []
        : [];

    if (!profile && addressesRes.status === "rejected") {
      return {
        success: false,
        error: "Unable to retrieve your account details right now.",
      };
    }

    const addresses = Array.isArray(rawAddresses)
      ? rawAddresses.map((addr: any) => ({
          label: addr.label,
          city: addr.city,
          state: addr.state,
          postalCode: addr.postalCode ?? addr.zipCode,
          country: addr.country,
          isDefault: Boolean(addr.isDefault),
        }))
      : [];

    return {
      success: true,
      data: {
        name: profile?.name,
        isVerified: Boolean(profile?.isVerified),
        addresses,
      },
    };
  } catch (err: any) {
    return {
      success: false,
      error: `Could not retrieve account details: ${err?.message ?? "unknown error"}`,
    };
  }
}
