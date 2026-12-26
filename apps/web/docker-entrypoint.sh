#!/bin/sh
set -eu
umask 077
SETTINGS="$(mktemp)"
trap 'rm -f "$SETTINGS"' EXIT
node - "$SETTINGS" <<'NODE'
const fs = require('node:fs')
const names = ['VITE_IDENTITY_MODE', 'VITE_OIDC_AUTHORITY', 'VITE_OIDC_CLIENT_ID', 'VITE_OIDC_SCOPES', 'OIDC_TEST_FIXTURE']
const mode = process.env.VITE_IDENTITY_MODE || 'development'
if (mode !== 'development' && mode !== 'oidc') throw new Error('Unsupported identity mode')
if (mode === 'oidc' && (!process.env.VITE_OIDC_AUTHORITY || !process.env.VITE_OIDC_CLIENT_ID)) throw new Error('OIDC public authority and client ID are required')
const settings = Object.fromEntries(names.filter((key) => process.env[key]).map((key) => [key, process.env[key]]))
settings.VITE_IDENTITY_MODE = mode
fs.writeFileSync(process.argv[2], 'window.__TICKETING_CONFIG__ = Object.assign(Object.create(null), ' + JSON.stringify(settings) + ');\n', { mode: 0o644 })
NODE
cp "$SETTINGS" /usr/share/nginx/html/runtime-config.js
exec nginx -g 'daemon off;'
