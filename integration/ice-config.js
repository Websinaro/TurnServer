'use strict';
// For the MAIN server: the answer to GET /calls/config, after checking the user is logged in.
//   res.json(iceConfig(userId))
// Phones try a direct path first (STUN) and use TURN only if that fails.
const crypto = require('crypto');

module.exports = (userId, {
  host = process.env.TURN_HOST,
  secret = process.env.TURN_SECRET,          // same value coturn has
  ttl = Number(process.env.TURN_TTL_SECONDS) || 4 * 3600, // longer than any call
  relayOnly = process.env.RELAY_ONLY === 'true',
} = {}) => {
  if (!host || !secret) return { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], relayOnly: false };
  // Short-lived credential (coturn use-auth-secret), so no TURN password ships in the app.
  const username = `${Math.floor(Date.now() / 1000) + ttl}:${userId}`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return {
    iceServers: [
      { urls: `stun:${host}:3478` },
      { urls: [`turn:${host}:3478?transport=udp`, `turn:${host}:3478?transport=tcp`], username, credential },
    ],
    relayOnly,
  };
};
