// Changes applied to yt-cast-receiver 2.1.0 while it is bundled (see build.mjs).
//
// Since mid-December 2026 YouTube refuses the lounge "bind" request of a screen
// without a screen Id secret ("403 Invalid or missing screen id secret"). The
// screen Id has to be requested with enable_screen_id_secret_generation=true,
// which returns {"screenId", "screenIdSecret"}, and the secret has to be sent
// with every bind request and with the pairing code requests.
//
// Same approach as the open upstream pull requests
// https://github.com/patrickkfkan/yt-cast-receiver/pull/12 and /pull/13.
// Remove this file once a fixed version is released.
//
// Every patch must match exactly once, otherwise the build fails, so a library
// update cannot silently skip one.

const S = '__classPrivateFieldGet(this, _Session_screen, "f")';
const B = '__classPrivateFieldGet(this, _Session_bindParams, "f")';
const P = '__classPrivateFieldGet(this, _PairingCodeRequestService_screen, "f")';

export default [
  {
    file: 'dist/lib/Constants.js',
    find: '/api/lounge/pairing/generate_screen_id`',
    replace: '/api/lounge/pairing/generate_screen_id?enable_screen_id_secret_generation=true`',
  },
  {
    file: 'dist/lib/app/BindParams.js',
    find: 'loungeIdToken: this.loungeIdToken,',
    replace: 'loungeIdToken: this.loungeIdToken, ...(this.screenIdSecret ? { screenIdSecret: this.screenIdSecret, enforce_screen_id_secret_validation: "true" } : {}),',
  },
  {
    file: 'dist/lib/app/Session.js',
    find: 'const screenId = await response.text();',
    replace: [
      'const raw = await response.text();',
      'let screenId = raw, secret;',
      'try { const j = JSON.parse(raw); if (j && typeof j.screenId === "string") { screenId = j.screenId; secret = typeof j.screenIdSecret === "string" ? j.screenIdSecret : undefined; } } catch { /* plain-text screen Id */ }',
      `${S}.secret = secret;`,
      `${B}.screenIdSecret = secret;`,
    ].join(' '),
  },
  {
    // A screen Id stored without its secret (older version) is not reused.
    file: 'dist/lib/app/Session.js',
    find: `if (storedMdxContext?.screenId) {\n                ${S}.id = storedMdxContext.screenId;`,
    replace: `if (storedMdxContext?.screenId && storedMdxContext?.screenIdSecret) {\n                ${S}.id = storedMdxContext.screenId; ${S}.secret = storedMdxContext.screenIdSecret; ${B}.screenIdSecret = storedMdxContext.screenIdSecret;`,
  },
  {
    file: 'dist/lib/app/Session.js',
    find: `'device_id': ${B}.id`,
    replace: `'device_id': ${B}.id, ...(${S}.secret ? { 'screenIdSecret': ${S}.secret, 'screenId': ${S}.id } : {})`,
  },
  {
    file: 'dist/lib/app/Session.js',
    find: `screenId: ${S}.id\n    };`,
    replace: `screenId: ${S}.id,\n        screenIdSecret: ${S}.secret\n    };`,
  },
  {
    file: 'dist/lib/app/PairingCodeRequestService.js',
    find: `'device_id': __classPrivateFieldGet(this, _PairingCodeRequestService_bindParams, "f").id`,
    replace: `'device_id': __classPrivateFieldGet(this, _PairingCodeRequestService_bindParams, "f").id, ...(${P}.secret ? { 'screenIdSecret': ${P}.secret, 'screenId': ${P}.id } : {})`,
  },
];
