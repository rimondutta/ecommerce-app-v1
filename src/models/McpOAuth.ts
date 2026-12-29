import mongoose from 'mongoose';

/**
 * RFC 7591 Registered OAuth 2.1 Clients for MCP integrations (isolated by serverTarget).
 */
const McpOAuthClientSchema = new mongoose.Schema(
  {
    clientId: { type: String, required: true, unique: true },
    clientSecretHash: { type: String, default: null, select: false },
    serverTarget: {
      type: String,
      enum: ['admin', 'customer', 'legacy'],
      default: 'customer',
      index: true,
    },
    clientName: { type: String, required: true },
    redirectUris: { type: [String], required: true },
    grantTypes: { type: [String], default: ['authorization_code', 'refresh_token'] },
    responseTypes: { type: [String], default: ['code'] },
    tokenEndpointAuthMethod: {
      type: String,
      enum: ['none', 'client_secret_post', 'client_secret_basic', 'private_key_jwt'],
      default: 'none',
    },
    jwksUri: { type: String, default: undefined },
    jwks: { type: mongoose.Schema.Types.Mixed, default: undefined },
    scopes: { type: [String], default: ['mcp:customer', 'mcp:customer:profile', 'mcp:customer:cart', 'mcp:customer:orders'] },
    clientUri: { type: String, default: undefined },
    createdByUserId: { type: String, default: null },
  },
  { timestamps: true }
);

/**
 * Short-lived OAuth 2.1 PKCE authorization codes (hashed at rest, single-use, bound to serverTarget & resource).
 */
const McpOAuthCodeSchema = new mongoose.Schema(
  {
    codeHash: { type: String, required: true, unique: true },
    serverTarget: {
      type: String,
      enum: ['admin', 'customer', 'legacy'],
      default: 'customer',
      index: true,
    },
    clientId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    redirectUri: { type: String, required: true },
    resource: { type: String, required: true },
    scopes: { type: [String], required: true },
    codeChallenge: { type: String, required: true },
    codeChallengeMethod: { type: String, enum: ['S256'], default: 'S256' },
    consumed: { type: Boolean, default: false },
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
  },
  { timestamps: true }
);

/**
 * Rotating OAuth 2.1 refresh tokens (hashed at rest, bound to serverTarget, client & audience).
 */
const McpOAuthRefreshTokenSchema = new mongoose.Schema(
  {
    tokenHash: { type: String, required: true, unique: true },
    jtiFamily: { type: String, required: true, index: true },
    serverTarget: {
      type: String,
      enum: ['admin', 'customer', 'legacy'],
      default: 'customer',
      index: true,
    },
    clientId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    resource: { type: String, required: true },
    scopes: { type: [String], required: true },
    revoked: { type: Boolean, default: false },
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
  },
  { timestamps: true }
);

/**
 * Revoked short-lived access token JTIs (auto-cleaned after JWT expiry via TTL).
 */
const McpRevokedTokenSchema = new mongoose.Schema(
  {
    jti: { type: String, required: true, unique: true },
    userId: { type: String, index: true },
    reason: { type: String, default: 'revoked' },
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
  },
  { timestamps: true }
);

/**
 * Short-lived customer email verification challenges for registration and passwordless login via Customer MCP.
 * Account creation does NOT complete until OTP verification succeeds.
 */
const CustomerOtpChallengeSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    purpose: { type: String, enum: ['register', 'login'], required: true, index: true },
    name: { type: String, trim: true },
    phone: { type: String, trim: true },
    passwordHash: { type: String, default: undefined },
    otpHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    lastSentAt: { type: Date, default: Date.now },
    consumed: { type: Boolean, default: false },
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
  },
  { timestamps: true }
);

CustomerOtpChallengeSchema.index({ email: 1, purpose: 1 });

export const McpOAuthClient =
  mongoose.models.McpOAuthClient || mongoose.model('McpOAuthClient', McpOAuthClientSchema);
export const McpOAuthCode =
  mongoose.models.McpOAuthCode || mongoose.model('McpOAuthCode', McpOAuthCodeSchema);
export const McpOAuthRefreshToken =
  mongoose.models.McpOAuthRefreshToken ||
  mongoose.model('McpOAuthRefreshToken', McpOAuthRefreshTokenSchema);
export const McpRevokedToken =
  mongoose.models.McpRevokedToken ||
  mongoose.model('McpRevokedToken', McpRevokedTokenSchema);
export const CustomerOtpChallenge =
  mongoose.models.CustomerOtpChallenge ||
  mongoose.model('CustomerOtpChallenge', CustomerOtpChallengeSchema);
