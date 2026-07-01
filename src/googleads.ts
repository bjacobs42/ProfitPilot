import { google } from "googleapis";

const ADS_API_VERSION = "v24";

async function getAccessToken(): Promise<string> {
  const auth = new google.auth.GoogleAuth({
    credentials: {
      client_email: process.env.GOOGLE_CLIENT_EMAIL,
      private_key: (process.env.GOOGLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"),
    },
    scopes: ["https://www.googleapis.com/auth/adwords"],
  });
  const token = await auth.getAccessToken();
  if (!token) throw new Error("Failed to obtain Google Ads access token");
  return token;
}

// dateStr: "DD-MM-YYYY" (sheet format)
export async function getAdSpendForDate(dateStr: string): Promise<number> {
  const [dd, mm, yyyy] = dateStr.split("-");
  const gaqlDate = `${yyyy}-${mm}-${dd}`; // YYYY-MM-DD for GAQL

  const customerId  = (process.env.GOOGLE_ADS_CUSTOMER_ID ?? "").replace(/-/g, "");
  const developerToken = process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
  const loginCustomerId = (process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID ?? "").replace(/-/g, "");

  if (!customerId)      throw new Error("GOOGLE_ADS_CUSTOMER_ID is not set");
  if (!developerToken)  throw new Error("GOOGLE_ADS_DEVELOPER_TOKEN is not set");
  if (!loginCustomerId) throw new Error("GOOGLE_ADS_LOGIN_CUSTOMER_ID is not set");

  const accessToken = await getAccessToken();

  const headers: Record<string, string> = {
    "Authorization":   `Bearer ${accessToken}`,
    "developer-token": developerToken,
    "Content-Type":    "application/json",
    "login-customer-id": loginCustomerId,
  };

  const res = await fetch(
    `https://googleads.googleapis.com/${ADS_API_VERSION}/customers/${customerId}/googleAds:search`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        query: `
          SELECT metrics.cost_micros
          FROM campaign
          WHERE segments.date = '${gaqlDate}'
            AND campaign.status != 'REMOVED'
        `,
      }),
    }
  );

  if (!res.ok) {
    throw new Error(`Google Ads API failed: ${res.status} ${await res.text()}`);
  }

  const data = await res.json() as {
    results?: Array<{ metrics?: { costMicros?: string } }>;
  };

  const totalMicros = (data.results ?? []).reduce(
    (sum, row) => sum + Number(row.metrics?.costMicros ?? 0),
    0,
  );

  return totalMicros / 1_000_000;
}
