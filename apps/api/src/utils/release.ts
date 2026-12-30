import type { FastifyRequest } from 'fastify';

export const STACKWIRE_VERSION = '1.1.0';
export const OPENAPI_SPEC_VERSION = '3.0.3';
export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const MCP_MANIFEST_SCHEMA_VERSION = '1.0';
export const MIN_COMPATIBLE_WEB_VERSION = '0.4.0';

export const DEFAULT_PUBLIC_API_URL = 'https://stackwire-api.vercel.app';
export const DEFAULT_PUBLIC_WEB_URL = 'https://stackwire-web.vercel.app';

export function getBuildCommit(): string | null {
  return (
    process.env.STACKWIRE_BUILD_ID ||
    process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) ||
    process.env.GITHUB_SHA?.slice(0, 12) ||
    null
  );
}

function isLocalHost(host: string): boolean {
  const bare = host.toLowerCase().replace(/^\[|\]$/g, '').split(':')[0] ?? '';
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1' || bare.endsWith('.local');
}

/**
 * Returns the validated canonical public base URL for generated docs,
 * OpenAPI specs, MCP manifests, llms.txt, and OAuth callbacks.
 * Enforces HTTPS for all non-local hosts even behind reverse proxies.
 */
export function getCanonicalApiUrl(request?: FastifyRequest): string {
  const configured = (process.env.PUBLIC_API_URL || process.env.STACKWIRE_PUBLIC_API_URL || '').trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (!isLocalHost(parsed.host)) {
        parsed.protocol = 'https:';
      }
      return parsed.toString().replace(/\/+$/, '');
    } catch {
      // Fall through to request-derived URL
    }
  }

  if (process.env.VERCEL || process.env.NODE_ENV==='production') return DEFAULT_PUBLIC_API_URL;
  if (request) {
    const rawHost =
      (request.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() ||
      (request.headers.host as string | undefined)?.trim() ||
      request.hostname ||
      '';

    if (rawHost) {
      const forwardedProto = (request.headers['x-forwarded-proto'] as string | undefined)
        ?.split(',')[0]
        ?.trim()
        ?.toLowerCase();
      const proto = isLocalHost(rawHost)
        ? forwardedProto === 'https' || request.protocol === 'https'
          ? 'https'
          : 'http'
        : 'https';
      return `${proto}://${rawHost}`.replace(/\/+$/, '');
    }
  }

  return DEFAULT_PUBLIC_API_URL;
}

export function getCanonicalWebUrl(): string {
  const configured = (process.env.PUBLIC_WEB_URL || process.env.STACKWIRE_PUBLIC_WEB_URL || '').trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (!isLocalHost(parsed.host)) parsed.protocol = 'https:';
      return parsed.toString().replace(/\/+$/, '');
    } catch {
      // Fallback
    }
  }
  return DEFAULT_PUBLIC_WEB_URL;
}

