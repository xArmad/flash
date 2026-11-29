// Imported first by _proof_google_accounts.mjs (imports are hoisted, so this must be
// its own module): a made-up desktop client, so the proof never needs, or reads, a
// real one from bridge/google-client.json.
process.env.FLASH_GOOGLE_CLIENT_ID = "000000000000-offlineproof.apps.googleusercontent.com";
process.env.FLASH_GOOGLE_CLIENT_SECRET = "offline-proof-not-a-real-client-secret";
