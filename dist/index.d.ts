#!/usr/bin/env node
/**
 * S3 MCP Server
 *
 * Provides tools to interact with AWS S3 (and S3-compatible) object storage.
 * Designed for website hosting maintenance: list, read, upload, delete, copy objects.
 *
 * Configuration via environment variables:
 *   AWS_ACCESS_KEY_ID      - (required) AWS access key ID
 *   AWS_SECRET_ACCESS_KEY  - (required) AWS secret access key
 *   AWS_REGION             - AWS region (default: us-east-1)
 *   AWS_ENDPOINT_URL       - Custom endpoint for S3-compatible services (MinIO, R2, etc.)
 *   S3_BUCKET              - Default bucket name (tools accept bucket param as override)
 *   ALLOW_WRITE            - Set to "true" to enable write/delete tools (default: read-only)
 *   CDN_DOMAIN             - CDN domain for s3_get_object_cdn_url (e.g. cdn.example.com or https://cdn.example.com)
 */
export {};
//# sourceMappingURL=index.d.ts.map