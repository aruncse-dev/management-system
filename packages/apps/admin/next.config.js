const path = require('path')
const { getGoogleAuthEnv } = require('../resolve-google-env.cjs')
const { securityHeaders } = require('../../shared/config/securityHeaders.cjs')

const { googleClientId: resolvedGoogleClientId } = getGoogleAuthEnv(__dirname)

const clientEnv = {
  NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL || '/api',
  VITE_GOOGLE_CLIENT_ID: resolvedGoogleClientId,
  NEXT_PUBLIC_GOOGLE_CLIENT_ID: resolvedGoogleClientId,
}

for (const [k, v] of Object.entries(clientEnv)) {
  if (v !== undefined && v !== null && String(v) !== '') {
    process.env[k] = String(v)
  }
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  swcMinify: true,
  experimental: {
    outputFileTracingRoot: path.join(__dirname, '../../..'),
  },
  env: clientEnv,
  async headers() {
    // CSP and the other security headers, on every route.
    return securityHeaders({ appDir: __dirname })
  },
  transpilePackages: [
    '@fintracker-vault/auth',
    '@fintracker-vault/db',
    '@fintracker-vault/ui',
    '@fintracker-vault/types',
    '@fintracker-vault/config',
    '@fintracker-vault/utils',
  ],
}

module.exports = nextConfig
