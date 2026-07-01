/**
 * One-time script to get a Google Ads OAuth2 refresh token.
 *
 * Setup:
 *   1. In Google Cloud Console → Credentials → your Web app OAuth client,
 *      add http://localhost:3000/callback to Authorized redirect URIs
 *   2. Fill in CLIENT_ID and CLIENT_SECRET below (or set as env vars)
 *   3. npx tsx scripts/get-refresh-token.ts
 *   4. Open the printed URL in your browser and authorize
 *   5. Copy the refresh token printed in the terminal into .env
 */

import "dotenv/config";
import * as http from "http";
import { google } from "googleapis";

const CLIENT_ID     = process.env.GOOGLE_ADS_CLIENT_ID     ?? "";
const CLIENT_SECRET = process.env.GOOGLE_ADS_CLIENT_SECRET ?? "";
const REDIRECT_URI  = "http://localhost:3000/callback";
const SCOPE         = "https://www.googleapis.com/auth/adwords";

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error("Set GOOGLE_ADS_CLIENT_ID and GOOGLE_ADS_CLIENT_SECRET in .env first");
  process.exit(1);
}

const oauth2Client = new google.auth.OAuth2(CLIENT_ID, CLIENT_SECRET, REDIRECT_URI);

const authUrl = oauth2Client.generateAuthUrl({
  access_type: "offline",
  scope: SCOPE,
  prompt: "consent", // forces refresh_token to be returned even if previously authorized
});

console.log("\nOpen this URL in your browser:\n");
console.log(authUrl);
console.log("\nWaiting for callback on http://localhost:3000/callback …\n");

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url!, "http://localhost:3000");
  const code = url.searchParams.get("code");

  if (!code) {
    res.end("No code received.");
    return;
  }

  res.end("Done! You can close this tab and check the terminal.");
  server.close();

  try {
    const { tokens } = await oauth2Client.getToken(code);
    console.log("\n✓  Tokens received\n");
    console.log("GOOGLE_ADS_REFRESH_TOKEN=" + tokens.refresh_token);
    console.log("\nAdd this to your .env file.\n");
  } catch (err) {
    console.error("Token exchange failed:", err);
    process.exit(1);
  }
});

server.listen(3000);
