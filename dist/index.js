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
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { S3Client, ListBucketsCommand, ListObjectsV2Command, GetObjectCommand, HeadObjectCommand, PutObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, CopyObjectCommand, S3ServiceException, } from "@aws-sdk/client-s3";
import { z } from "zod";
import { readFileSync } from "fs";
import { resolve } from "path";
function loadConfig() {
    const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
    if (!accessKeyId || !secretAccessKey) {
        console.error("ERROR: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY environment variables are required.");
        process.exit(1);
    }
    return {
        accessKeyId,
        secretAccessKey,
        region: process.env.AWS_REGION ?? "us-east-1",
        endpoint: process.env.AWS_ENDPOINT_URL,
        defaultBucket: process.env.S3_BUCKET,
        allowWrite: process.env.ALLOW_WRITE === "true",
        cdnDomain: process.env.CDN_DOMAIN,
    };
}
const config = loadConfig();
// ---------------------------------------------------------------------------
// S3 Client
// ---------------------------------------------------------------------------
const s3 = new S3Client({
    region: config.region,
    credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
    },
    ...(config.endpoint
        ? { endpoint: config.endpoint, forcePathStyle: true }
        : {}),
});
// ---------------------------------------------------------------------------
// Shared utilities
// ---------------------------------------------------------------------------
const CHARACTER_LIMIT = 25000;
var ResponseFormat;
(function (ResponseFormat) {
    ResponseFormat["MARKDOWN"] = "markdown";
    ResponseFormat["JSON"] = "json";
})(ResponseFormat || (ResponseFormat = {}));
/** Resolve the target bucket: use provided value, fall back to S3_BUCKET env var. */
function resolveBucket(bucket) {
    const resolved = bucket ?? config.defaultBucket;
    if (!resolved) {
        throw new Error("Bucket name is required. Set the S3_BUCKET environment variable or pass the 'bucket' parameter.");
    }
    return resolved;
}
/** Format byte counts as human-readable strings. */
function formatSize(bytes) {
    if (bytes < 1024)
        return `${bytes} B`;
    if (bytes < 1024 * 1024)
        return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
/** Consume a Node.js readable stream and return its contents as a Buffer. */
async function streamToBuffer(stream) {
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}
/** Infer a MIME content-type from a file key extension. */
function inferContentType(key) {
    const ext = key.split(".").pop()?.toLowerCase() ?? "";
    const map = {
        html: "text/html; charset=utf-8",
        htm: "text/html; charset=utf-8",
        css: "text/css; charset=utf-8",
        js: "application/javascript; charset=utf-8",
        mjs: "application/javascript; charset=utf-8",
        json: "application/json; charset=utf-8",
        xml: "application/xml; charset=utf-8",
        txt: "text/plain; charset=utf-8",
        md: "text/markdown; charset=utf-8",
        svg: "image/svg+xml",
        ico: "image/x-icon",
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        gif: "image/gif",
        webp: "image/webp",
        woff: "font/woff",
        woff2: "font/woff2",
        pdf: "application/pdf",
    };
    return map[ext] ?? "application/octet-stream";
}
/** Return true if the content-type is text-based (safe to decode as UTF-8). */
function isTextContentType(contentType) {
    return (contentType.startsWith("text/") ||
        contentType.includes("json") ||
        contentType.includes("xml") ||
        contentType.includes("javascript") ||
        contentType.includes("svg") ||
        contentType.includes("markdown"));
}
/**
 * Encode each path segment of an object key for use in a URL.
 * Preserves '/' separators while encoding special characters within segments.
 */
function encodeKey(key) {
    return key.split("/").map(encodeURIComponent).join("/");
}
/**
 * Build the direct S3 access URL for an object.
 * - Custom endpoint (MinIO, R2, …): path-style  → {endpoint}/{bucket}/{key}
 * - AWS S3: virtual-hosted-style               → https://{bucket}.s3.{region}.amazonaws.com/{key}
 */
function buildS3Url(bucket, key) {
    const encoded = encodeKey(key);
    if (config.endpoint) {
        const base = config.endpoint.replace(/\/$/, "");
        return `${base}/${bucket}/${encoded}`;
    }
    return `https://${bucket}.s3.${config.region}.amazonaws.com/${encoded}`;
}
/**
 * Build a CDN URL for an object using the configured CDN_DOMAIN.
 * Automatically prepends "https://" when no scheme is present.
 */
function buildCdnUrl(key, cdnDomain) {
    const base = /^https?:\/\//i.test(cdnDomain)
        ? cdnDomain.replace(/\/$/, "")
        : `https://${cdnDomain.replace(/\/$/, "")}`;
    return `${base}/${encodeKey(key)}`;
}
/** Convert an S3 error into a human-readable, actionable string. */
function handleS3Error(error) {
    if (error instanceof S3ServiceException) {
        switch (error.name) {
            case "NoSuchKey":
                return "Error: Object not found. Verify the key exists in the bucket.";
            case "NoSuchBucket":
                return "Error: Bucket not found. Verify the bucket name is correct.";
            case "AccessDenied":
                return "Error: Access denied. Check your AWS credentials and IAM permissions.";
            case "InvalidAccessKeyId":
                return "Error: Invalid AWS access key. Check AWS_ACCESS_KEY_ID.";
            case "SignatureDoesNotMatch":
                return "Error: Invalid AWS secret key. Check AWS_SECRET_ACCESS_KEY.";
            default:
                return `Error: S3 error (${error.name}): ${error.message}`;
        }
    }
    if (error instanceof Error) {
        return `Error: ${error.message}`;
    }
    return "Error: Unknown error occurred.";
}
// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------
const server = new McpServer({
    name: "s3-mcp-server",
    version: "1.0.0",
});
// ---------------------------------------------------------------------------
// Read-only tools (always available)
// ---------------------------------------------------------------------------
// ── s3_list_buckets ──────────────────────────────────────────────────────────
server.registerTool("s3_list_buckets", {
    title: "List S3 Buckets",
    description: `List all S3 buckets accessible with the configured credentials.

Returns bucket names and creation dates.

Returns:
  Array of buckets with name and creation_date fields.

Examples:
  - Discover available buckets: {}`,
    inputSchema: z.object({}).strict(),
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
    },
}, async () => {
    try {
        const result = await s3.send(new ListBucketsCommand({}));
        const buckets = (result.Buckets ?? []).map((b) => ({
            name: b.Name ?? "",
            creation_date: b.CreationDate?.toISOString() ?? "",
        }));
        const text = [
            "# S3 Buckets",
            "",
            `Found ${buckets.length} bucket(s)`,
            "",
            ...buckets.map((b) => `- **${b.name}** (created: ${b.creation_date})`),
        ].join("\n");
        return {
            content: [{ type: "text", text }],
            structuredContent: { buckets },
        };
    }
    catch (error) {
        return {
            content: [{ type: "text", text: handleS3Error(error) }],
            isError: true,
        };
    }
});
// ── s3_list_objects ──────────────────────────────────────────────────────────
const ListObjectsSchema = z
    .object({
    bucket: z
        .string()
        .optional()
        .describe("S3 bucket name. Uses S3_BUCKET environment variable if not provided."),
    prefix: z
        .string()
        .optional()
        .describe("Filter objects whose key starts with this prefix, e.g. 'blog/' or 'assets/images/'"),
    delimiter: z
        .string()
        .optional()
        .describe("Key grouping delimiter. Use '/' for directory-style listing (returns common_prefixes for virtual folders)"),
    max_keys: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .default(100)
        .describe("Maximum number of objects to return (1–1000, default: 100)"),
    continuation_token: z
        .string()
        .optional()
        .describe("Pagination token from a previous response's next_continuation_token field"),
    response_format: z
        .nativeEnum(ResponseFormat)
        .default(ResponseFormat.MARKDOWN)
        .describe("Output format: 'markdown' for human-readable, 'json' for machine-readable"),
})
    .strict();
server.registerTool("s3_list_objects", {
    title: "List S3 Objects",
    description: `List objects in an S3 bucket with optional prefix filtering and cursor pagination.

Useful for browsing bucket contents, finding files by path prefix, or navigating the bucket like a file system using a '/' delimiter.

Args:
  - bucket (string, optional): Bucket name. Uses S3_BUCKET env var if omitted.
  - prefix (string, optional): Key prefix filter (e.g. 'blog/', 'pages/about')
  - delimiter (string, optional): Group keys by delimiter; '/' gives virtual directory listing
  - max_keys (number): Max objects per page, 1–1000 (default: 100)
  - continuation_token (string, optional): Cursor for the next page from a prior response
  - response_format ('markdown' | 'json'): Output format (default: 'markdown')

Returns:
  For JSON format:
  {
    "bucket": string,
    "prefix": string,
    "key_count": number,
    "objects": [{ "key": string, "size": number, "last_modified": string, "etag": string, "storage_class": string }],
    "common_prefixes": string[],    // virtual subdirectory prefixes (when delimiter is set)
    "is_truncated": boolean,
    "next_continuation_token": string  // present only when is_truncated is true
  }

Examples:
  - List all: {}
  - Browse a folder: { prefix: "blog/", delimiter: "/" }
  - Next page: { continuation_token: "<token from prior response>" }`,
    inputSchema: ListObjectsSchema,
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
    },
}, async (params) => {
    try {
        const bucket = resolveBucket(params.bucket);
        const result = await s3.send(new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: params.prefix,
            Delimiter: params.delimiter,
            MaxKeys: params.max_keys,
            ContinuationToken: params.continuation_token,
        }));
        const objects = (result.Contents ?? []).map((obj) => ({
            key: obj.Key ?? "",
            size: obj.Size ?? 0,
            last_modified: obj.LastModified?.toISOString() ?? "",
            etag: (obj.ETag ?? "").replace(/"/g, ""),
            storage_class: obj.StorageClass ?? "STANDARD",
        }));
        const common_prefixes = (result.CommonPrefixes ?? []).map((cp) => cp.Prefix ?? "");
        const output = {
            bucket,
            prefix: params.prefix ?? "",
            key_count: result.KeyCount ?? 0,
            objects,
            common_prefixes,
            is_truncated: result.IsTruncated ?? false,
            ...(result.IsTruncated && result.NextContinuationToken
                ? { next_continuation_token: result.NextContinuationToken }
                : {}),
        };
        let text;
        if (params.response_format === ResponseFormat.JSON) {
            text = JSON.stringify(output, null, 2);
        }
        else {
            const lines = [
                `# S3 Objects — ${bucket}${params.prefix ? ` (prefix: ${params.prefix})` : ""}`,
                "",
                `Found ${output.key_count} object(s)`,
                "",
            ];
            if (common_prefixes.length > 0) {
                lines.push("## Directories (common prefixes)");
                for (const cp of common_prefixes)
                    lines.push(`- 📁 \`${cp}\``);
                lines.push("");
            }
            if (objects.length > 0) {
                lines.push("## Files");
                for (const obj of objects) {
                    lines.push(`- \`${obj.key}\` — ${formatSize(obj.size)}, modified: ${obj.last_modified}`);
                }
            }
            if (result.IsTruncated) {
                lines.push("", `> More results available. Use \`continuation_token: "${result.NextContinuationToken}"\` for the next page.`);
            }
            text = lines.join("\n");
        }
        return {
            content: [{ type: "text", text }],
            structuredContent: output,
        };
    }
    catch (error) {
        return {
            content: [{ type: "text", text: handleS3Error(error) }],
            isError: true,
        };
    }
});
// ── s3_head_object ───────────────────────────────────────────────────────────
const HeadObjectSchema = z
    .object({
    bucket: z
        .string()
        .optional()
        .describe("S3 bucket name. Uses S3_BUCKET env var if omitted."),
    key: z
        .string()
        .min(1)
        .describe("Object key to inspect, e.g. 'index.html' or 'assets/logo.png'"),
})
    .strict();
server.registerTool("s3_head_object", {
    title: "Get S3 Object Metadata",
    description: `Retrieve metadata for an S3 object without downloading its content.

Use this to check whether an object exists, its size, content-type, and custom metadata tags — without the cost of fetching the full body.

Args:
  - bucket (string, optional): Bucket name. Uses S3_BUCKET env var if omitted.
  - key (string, required): Object key to inspect

Returns:
  {
    "bucket": string, "key": string,
    "content_type": string, "content_length": number,
    "last_modified": string, "etag": string,
    "storage_class": string,
    "cache_control": string,      // optional
    "content_encoding": string,   // optional
    "metadata": { [key: string]: string }
  }

Examples:
  - Check if file exists: { key: "index.html" }
  - Inspect asset: { bucket: "my-site", key: "assets/logo.png" }`,
    inputSchema: HeadObjectSchema,
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
    },
}, async (params) => {
    try {
        const bucket = resolveBucket(params.bucket);
        const result = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: params.key }));
        const output = {
            bucket,
            key: params.key,
            content_type: result.ContentType ?? "",
            content_length: result.ContentLength ?? 0,
            last_modified: result.LastModified?.toISOString() ?? "",
            etag: (result.ETag ?? "").replace(/"/g, ""),
            storage_class: result.StorageClass ?? "STANDARD",
            ...(result.CacheControl
                ? { cache_control: result.CacheControl }
                : {}),
            ...(result.ContentEncoding
                ? { content_encoding: result.ContentEncoding }
                : {}),
            metadata: result.Metadata ?? {},
        };
        const rows = [
            ["Bucket", output.bucket],
            ["Key", output.key],
            ["Content-Type", output.content_type],
            [
                "Size",
                `${formatSize(output.content_length)} (${output.content_length} bytes)`,
            ],
            ["Last Modified", output.last_modified],
            ["ETag", output.etag],
            ["Storage Class", output.storage_class],
            ...(output.cache_control
                ? [["Cache-Control", output.cache_control]]
                : []),
            ...(output.content_encoding
                ? [["Content-Encoding", output.content_encoding]]
                : []),
        ];
        const lines = [
            `# Object Metadata: ${params.key}`,
            "",
            "| Property | Value |",
            "|----------|-------|",
            ...rows.map(([k, v]) => `| ${k} | ${v} |`),
        ];
        if (Object.keys(output.metadata).length > 0) {
            lines.push("", "## Custom Metadata");
            for (const [k, v] of Object.entries(output.metadata)) {
                lines.push(`- **${k}**: ${v}`);
            }
        }
        return {
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: output,
        };
    }
    catch (error) {
        return {
            content: [{ type: "text", text: handleS3Error(error) }],
            isError: true,
        };
    }
});
// ── s3_get_object ────────────────────────────────────────────────────────────
const GetObjectSchema = z
    .object({
    bucket: z
        .string()
        .optional()
        .describe("S3 bucket name. Uses S3_BUCKET env var if omitted."),
    key: z
        .string()
        .min(1)
        .describe("Object key to retrieve, e.g. 'index.html' or 'blog/post.md'"),
})
    .strict();
server.registerTool("s3_get_object", {
    title: "Get S3 Object Content",
    description: `Download and return the content of an S3 object.

Text-based files (HTML, CSS, JS, JSON, Markdown, XML, SVG, plain text) are returned as UTF-8 strings. Binary files are returned as base64-encoded strings. Content is truncated at ${CHARACTER_LIMIT} characters with a notice.

Args:
  - bucket (string, optional): Bucket name. Uses S3_BUCKET env var if omitted.
  - key (string, required): Object key to retrieve

Returns:
  Object content (text or base64) plus metadata:
  {
    "bucket": string, "key": string,
    "content_type": string, "content_length": number,
    "last_modified": string, "etag": string,
    "encoding": "utf-8" | "base64",
    "truncated": boolean,
    "content": string
  }

Examples:
  - Read a page: { key: "index.html" }
  - Read a config: { key: "config.json" }
  - Read from specific bucket: { bucket: "my-site", key: "about.html" }`,
    inputSchema: GetObjectSchema,
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
    },
}, async (params) => {
    try {
        const bucket = resolveBucket(params.bucket);
        const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: params.key }));
        const contentType = result.ContentType ?? "application/octet-stream";
        const isText = isTextContentType(contentType);
        let content = "";
        let encoding = "utf-8";
        let truncated = false;
        if (result.Body) {
            const buf = await streamToBuffer(result.Body);
            if (isText) {
                content = buf.toString("utf-8");
                encoding = "utf-8";
            }
            else {
                content = buf.toString("base64");
                encoding = "base64";
            }
            if (content.length > CHARACTER_LIMIT) {
                content = content.substring(0, CHARACTER_LIMIT);
                truncated = true;
            }
        }
        const metadata = {
            bucket,
            key: params.key,
            content_type: contentType,
            content_length: result.ContentLength ?? 0,
            last_modified: result.LastModified?.toISOString() ?? "",
            etag: (result.ETag ?? "").replace(/"/g, ""),
            encoding,
            truncated,
            content,
        };
        const text = [
            `# Object: ${params.key}`,
            "",
            `**Bucket**: ${bucket}`,
            `**Content-Type**: ${contentType}`,
            `**Size**: ${formatSize(metadata.content_length)}`,
            `**Last Modified**: ${metadata.last_modified}`,
            `**ETag**: ${metadata.etag}`,
            ...(truncated
                ? [
                    `**Warning**: Content truncated at ${CHARACTER_LIMIT} characters. Use s3_head_object for metadata only.`,
                ]
                : []),
            "",
            "## Content",
            "",
            encoding === "base64"
                ? `*(binary file — base64 encoded)*\n\`\`\`\n${content}\n\`\`\``
                : content,
        ].join("\n");
        return {
            content: [{ type: "text", text }],
            structuredContent: metadata,
        };
    }
    catch (error) {
        return {
            content: [{ type: "text", text: handleS3Error(error) }],
            isError: true,
        };
    }
});
// ── s3_get_object_url ────────────────────────────────────────────────────────
const GetObjectUrlSchema = z
    .object({
    bucket: z
        .string()
        .optional()
        .describe("S3 bucket name. Uses S3_BUCKET env var if omitted."),
    key: z
        .string()
        .min(1)
        .describe("Object key, e.g. 'index.html' or 'assets/logo.png'"),
})
    .strict();
server.registerTool("s3_get_object_url", {
    title: "Get S3 Object URL",
    description: `Return the direct S3 access URL for an object.

For AWS S3 this is the virtual-hosted-style URL:
  https://{bucket}.s3.{region}.amazonaws.com/{key}

For custom endpoints (MinIO, Cloudflare R2, etc.) this is the path-style URL:
  {AWS_ENDPOINT_URL}/{bucket}/{key}

Note: The URL is only publicly accessible if the object or bucket has public read access (ACL or bucket policy). For private objects use a presigned URL instead.

Args:
  - bucket (string, optional): Bucket name. Uses S3_BUCKET env var if omitted.
  - key (string, required): Object key

Returns:
  { "bucket": string, "key": string, "url": string }

Examples:
  - Get URL for a page: { key: "index.html" }
  - Get URL for an asset: { bucket: "my-site", key: "images/hero.png" }`,
    inputSchema: GetObjectUrlSchema,
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
    },
}, async (params) => {
    try {
        const bucket = resolveBucket(params.bucket);
        const url = buildS3Url(bucket, params.key);
        const output = { bucket, key: params.key, url };
        const text = [
            `# S3 Object URL`,
            "",
            `**Bucket**: ${bucket}`,
            `**Key**: ${params.key}`,
            `**URL**: ${url}`,
        ].join("\n");
        return {
            content: [{ type: "text", text }],
            structuredContent: output,
        };
    }
    catch (error) {
        return {
            content: [{ type: "text", text: handleS3Error(error) }],
            isError: true,
        };
    }
});
// ── s3_get_object_cdn_url ─────────────────────────────────────────────────────
const GetObjectCdnUrlSchema = z
    .object({
    bucket: z
        .string()
        .optional()
        .describe("S3 bucket name. Used only for reference in the response; CDN URLs do not include the bucket. Uses S3_BUCKET env var if omitted."),
    key: z
        .string()
        .min(1)
        .describe("Object key, e.g. 'index.html' or 'assets/logo.png'"),
})
    .strict();
server.registerTool("s3_get_object_cdn_url", {
    title: "Get CDN URL for S3 Object",
    description: `Return the CDN access URL for an object using the configured CDN domain (CDN_DOMAIN env var).

The CDN URL is constructed as:
  https://{CDN_DOMAIN}/{key}

This assumes the CDN is configured to serve from the S3 bucket at the root path (no bucket name in the URL), which is the standard setup for CloudFront, Cloudflare, BunnyCDN, and similar CDNs fronting an S3 origin.

Requires CDN_DOMAIN to be set in the MCP server environment variables.

Args:
  - bucket (string, optional): Bucket name for reference only. Uses S3_BUCKET env var if omitted.
  - key (string, required): Object key

Returns:
  { "bucket": string, "key": string, "cdn_domain": string, "cdn_url": string, "s3_url": string }

Examples:
  - Get CDN URL for a page: { key: "index.html" }
  - Get CDN URL for an image: { key: "assets/images/hero.jpg" }`,
    inputSchema: GetObjectCdnUrlSchema,
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
    },
}, async (params) => {
    if (!config.cdnDomain) {
        return {
            content: [
                {
                    type: "text",
                    text: "Error: CDN_DOMAIN environment variable is not configured. Set it to your CDN domain (e.g. cdn.example.com) in the MCP server env block.",
                },
            ],
            isError: true,
        };
    }
    try {
        const bucket = resolveBucket(params.bucket);
        const cdnUrl = buildCdnUrl(params.key, config.cdnDomain);
        const s3Url = buildS3Url(bucket, params.key);
        const output = {
            bucket,
            key: params.key,
            cdn_domain: config.cdnDomain,
            cdn_url: cdnUrl,
            s3_url: s3Url,
        };
        const text = [
            `# CDN Object URL`,
            "",
            `**Bucket**: ${bucket}`,
            `**Key**: ${params.key}`,
            `**CDN Domain**: ${config.cdnDomain}`,
            `**CDN URL**: ${cdnUrl}`,
            `**S3 URL**: ${s3Url}`,
        ].join("\n");
        return {
            content: [{ type: "text", text }],
            structuredContent: output,
        };
    }
    catch (error) {
        return {
            content: [{ type: "text", text: handleS3Error(error) }],
            isError: true,
        };
    }
});
// ---------------------------------------------------------------------------
// Write tools — only registered when ALLOW_WRITE=true
// ---------------------------------------------------------------------------
if (config.allowWrite) {
    // ── s3_put_object ──────────────────────────────────────────────────────────
    const PutObjectSchema = z
        .object({
        bucket: z
            .string()
            .optional()
            .describe("S3 bucket name. Uses S3_BUCKET env var if omitted."),
        key: z
            .string()
            .min(1)
            .describe("Object key (file path) to create/overwrite, e.g. 'index.html' or 'css/style.css'"),
        content: z
            .string()
            .describe("File content as a string (text files: HTML, CSS, JS, JSON, etc.)"),
        content_type: z
            .string()
            .optional()
            .describe("MIME type (e.g. 'text/html; charset=utf-8'). Auto-detected from the key extension if omitted."),
        cache_control: z
            .string()
            .optional()
            .describe("Cache-Control header, e.g. 'max-age=86400', 'no-cache', 'public, max-age=31536000'"),
        metadata: z
            .record(z.string())
            .optional()
            .describe("Custom metadata key-value pairs to attach to the object"),
    })
        .strict();
    server.registerTool("s3_put_object", {
        title: "Upload / Update S3 Object",
        description: `Upload or overwrite an object in an S3 bucket.

Creates a new object or replaces an existing one. Ideal for updating HTML pages, CSS stylesheets, JavaScript files, JSON configuration, and other text-based web assets. The content-type is auto-detected from the key extension when not specified.

Args:
  - bucket (string, optional): Bucket name. Uses S3_BUCKET env var if omitted.
  - key (string, required): Object key/path (e.g. 'index.html', 'blog/2024/post.html')
  - content (string, required): File content as a UTF-8 string
  - content_type (string, optional): MIME type. Auto-detected from key extension.
  - cache_control (string, optional): Cache-Control header value
  - metadata (object, optional): Custom metadata key-value pairs

Returns:
  { "bucket": string, "key": string, "content_type": string, "etag": string, "size": number }

Examples:
  - Upload a page: { key: "index.html", content: "<html>...</html>" }
  - Upload JSON: { key: "data/config.json", content: "{...}", content_type: "application/json" }
  - With caching: { key: "css/app.css", content: "...", cache_control: "max-age=31536000" }`,
        inputSchema: PutObjectSchema,
        annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
    }, async (params) => {
        try {
            const bucket = resolveBucket(params.bucket);
            const contentType = params.content_type ?? inferContentType(params.key);
            const result = await s3.send(new PutObjectCommand({
                Bucket: bucket,
                Key: params.key,
                Body: params.content,
                ContentType: contentType,
                ...(params.cache_control
                    ? { CacheControl: params.cache_control }
                    : {}),
                ...(params.metadata ? { Metadata: params.metadata } : {}),
            }));
            const output = {
                bucket,
                key: params.key,
                content_type: contentType,
                etag: (result.ETag ?? "").replace(/"/g, ""),
                size: Buffer.byteLength(params.content, "utf-8"),
            };
            const text = [
                "# Upload Successful",
                "",
                `**Bucket**: ${bucket}`,
                `**Key**: ${params.key}`,
                `**Content-Type**: ${contentType}`,
                `**Size**: ${formatSize(output.size)}`,
                `**ETag**: ${output.etag}`,
            ].join("\n");
            return {
                content: [{ type: "text", text }],
                structuredContent: output,
            };
        }
        catch (error) {
            return {
                content: [{ type: "text", text: handleS3Error(error) }],
                isError: true,
            };
        }
    });
    // ── s3_upload_file ─────────────────────────────────────────────────────────
    const UploadFileSchema = z
        .object({
        bucket: z
            .string()
            .optional()
            .describe("S3 bucket name. Uses S3_BUCKET env var if omitted."),
        file_path: z
            .string()
            .min(1)
            .describe("Local file path to upload, e.g. '/var/www/html/index.html' or './dist/bundle.js'"),
        key: z
            .string()
            .optional()
            .describe("S3 object key. Defaults to the basename of file_path if omitted. Use this to set a different path, e.g. 'assets/images/logo.png'"),
        content_type: z
            .string()
            .optional()
            .describe("MIME type (e.g. 'image/png'). Auto-detected from the key extension if omitted."),
        cache_control: z
            .string()
            .optional()
            .describe("Cache-Control header, e.g. 'max-age=86400', 'no-cache', 'public, max-age=31536000'"),
        metadata: z
            .record(z.string())
            .optional()
            .describe("Custom metadata key-value pairs to attach to the object"),
    })
        .strict();
    server.registerTool("s3_upload_file", {
        title: "Upload Local File to S3",
        description: `Upload a local file to S3 as binary data.

Supports any file type (images, fonts, PDFs, archives, etc.) — the file is read as a Buffer and uploaded directly to S3 without UTF-8 encoding. The S3 key defaults to the file basename; use the 'key' parameter to customize the destination path.

Args:
  - bucket (string, optional): Bucket name. Uses S3_BUCKET env var if omitted.
  - file_path (string, required): Absolute or relative path to the local file
  - key (string, optional): S3 object key. Defaults to basename of file_path.
  - content_type (string, optional): MIME type. Auto-detected from key extension.
  - cache_control (string, optional): Cache-Control header value
  - metadata (object, optional): Custom metadata key-value pairs

Returns:
  { "bucket": string, "key": string, "file_path": string, "content_type": string, "etag": string, "size": number }

Examples:
  - Upload an image: { file_path: "./public/logo.png" }
  - Upload with custom key: { file_path: "./dist/index.html", key: "index.html" }
  - Upload PDF: { file_path: "/docs/report.pdf", key: "files/report.pdf", content_type: "application/pdf" }`,
        inputSchema: UploadFileSchema,
        annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
    }, async (params) => {
        try {
            const bucket = resolveBucket(params.bucket);
            const resolvedPath = resolve(params.file_path);
            const key = params.key ?? resolve(params.file_path).split("/").pop() ?? params.file_path;
            const contentType = params.content_type ?? inferContentType(key);
            // Read file as binary Buffer
            const body = readFileSync(resolvedPath);
            const result = await s3.send(new PutObjectCommand({
                Bucket: bucket,
                Key: key,
                Body: body,
                ContentType: contentType,
                ...(params.cache_control
                    ? { CacheControl: params.cache_control }
                    : {}),
                ...(params.metadata ? { Metadata: params.metadata } : {}),
            }));
            const output = {
                bucket,
                key,
                file_path: resolvedPath,
                content_type: contentType,
                etag: (result.ETag ?? "").replace(/"/g, ""),
                size: body.length,
            };
            const text = [
                "# File Upload Successful",
                "",
                `**Bucket**: ${bucket}`,
                `**Key**: ${key}`,
                `**Local path**: ${resolvedPath}`,
                `**Content-Type**: ${contentType}`,
                `**Size**: ${formatSize(output.size)}`,
                `**ETag**: ${output.etag}`,
            ].join("\n");
            return {
                content: [{ type: "text", text }],
                structuredContent: output,
            };
        }
        catch (error) {
            // Handle fs errors (file not found, permission denied)
            if (error instanceof Error) {
                if (error.code === "ENOENT") {
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Error: File not found: ${params.file_path}`,
                            },
                        ],
                        isError: true,
                    };
                }
                if (error.code === "EACCES") {
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Error: Permission denied reading file: ${params.file_path}`,
                            },
                        ],
                        isError: true,
                    };
                }
            }
            return {
                content: [{ type: "text", text: handleS3Error(error) }],
                isError: true,
            };
        }
    });
    // ── s3_delete_object ───────────────────────────────────────────────────────
    const DeleteObjectSchema = z
        .object({
        bucket: z
            .string()
            .optional()
            .describe("S3 bucket name. Uses S3_BUCKET env var if omitted."),
        key: z
            .string()
            .min(1)
            .describe("Key of the object to delete"),
    })
        .strict();
    server.registerTool("s3_delete_object", {
        title: "Delete S3 Object",
        description: `Delete a single object from an S3 bucket.

This operation is permanent unless the bucket has versioning enabled. Use s3_delete_objects to delete multiple objects at once.

Args:
  - bucket (string, optional): Bucket name. Uses S3_BUCKET env var if omitted.
  - key (string, required): Key of the object to delete

Returns:
  { "bucket": string, "key": string, "deleted": true }

Examples:
  - Remove an old page: { key: "old-post.html" }
  - Remove an asset: { bucket: "my-site", key: "images/old-logo.png" }`,
        inputSchema: DeleteObjectSchema,
        annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: true,
            openWorldHint: true,
        },
    }, async (params) => {
        try {
            const bucket = resolveBucket(params.bucket);
            await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: params.key }));
            const output = { bucket, key: params.key, deleted: true };
            return {
                content: [
                    {
                        type: "text",
                        text: `Successfully deleted \`${params.key}\` from bucket \`${bucket}\`.`,
                    },
                ],
                structuredContent: output,
            };
        }
        catch (error) {
            return {
                content: [{ type: "text", text: handleS3Error(error) }],
                isError: true,
            };
        }
    });
    // ── s3_delete_objects ──────────────────────────────────────────────────────
    const DeleteObjectsSchema = z
        .object({
        bucket: z
            .string()
            .optional()
            .describe("S3 bucket name. Uses S3_BUCKET env var if omitted."),
        keys: z
            .array(z.string().min(1))
            .min(1)
            .max(1000)
            .describe("Array of object keys to delete (1–1000 keys per request)"),
    })
        .strict();
    server.registerTool("s3_delete_objects", {
        title: "Batch Delete S3 Objects",
        description: `Delete multiple S3 objects in a single request (up to 1000 keys).

More efficient than calling s3_delete_object repeatedly. Permanent unless versioning is enabled.

Args:
  - bucket (string, optional): Bucket name. Uses S3_BUCKET env var if omitted.
  - keys (string[], required): Array of object keys to delete (1–1000 keys)

Returns:
  {
    "bucket": string,
    "deleted_count": number, "deleted": string[],
    "error_count": number,   "errors": [{ "key": string, "code": string, "message": string }]
  }

Examples:
  - Remove old posts: { keys: ["blog/old-1.html", "blog/old-2.html", "blog/old-3.html"] }`,
        inputSchema: DeleteObjectsSchema,
        annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: true,
            openWorldHint: true,
        },
    }, async (params) => {
        try {
            const bucket = resolveBucket(params.bucket);
            const result = await s3.send(new DeleteObjectsCommand({
                Bucket: bucket,
                Delete: {
                    Objects: params.keys.map((key) => ({ Key: key })),
                    Quiet: false,
                },
            }));
            const deleted = (result.Deleted ?? []).map((d) => d.Key ?? "");
            const errors = (result.Errors ?? []).map((e) => ({
                key: e.Key ?? "",
                code: e.Code ?? "",
                message: e.Message ?? "",
            }));
            const output = {
                bucket,
                deleted_count: deleted.length,
                deleted,
                error_count: errors.length,
                errors,
            };
            const lines = [
                "# Batch Delete Results",
                "",
                `**Bucket**: ${bucket}`,
                `**Deleted**: ${deleted.length} object(s)`,
                `**Errors**: ${errors.length}`,
                ...(errors.length > 0
                    ? [
                        "",
                        "## Errors",
                        ...errors.map((e) => `- \`${e.key}\`: ${e.code} — ${e.message}`),
                    ]
                    : []),
            ];
            return {
                content: [{ type: "text", text: lines.join("\n") }],
                structuredContent: output,
            };
        }
        catch (error) {
            return {
                content: [{ type: "text", text: handleS3Error(error) }],
                isError: true,
            };
        }
    });
    // ── s3_copy_object ─────────────────────────────────────────────────────────
    const CopyObjectSchema = z
        .object({
        source_bucket: z
            .string()
            .optional()
            .describe("Source bucket name. Uses S3_BUCKET env var if omitted."),
        source_key: z
            .string()
            .min(1)
            .describe("Source object key to copy from"),
        dest_bucket: z
            .string()
            .optional()
            .describe("Destination bucket name. Defaults to source_bucket if omitted."),
        dest_key: z
            .string()
            .min(1)
            .describe("Destination object key to copy to"),
    })
        .strict();
    server.registerTool("s3_copy_object", {
        title: "Copy S3 Object",
        description: `Copy an S3 object from one key to another (within the same bucket or across buckets).

Use this to rename files (copy then delete the source), duplicate templates, or move content between paths. No data transfer cost within the same region.

Args:
  - source_bucket (string, optional): Source bucket. Uses S3_BUCKET env var if omitted.
  - source_key (string, required): Source object key
  - dest_bucket (string, optional): Destination bucket. Defaults to source_bucket.
  - dest_key (string, required): Destination object key

Returns:
  { "source_bucket": string, "source_key": string, "dest_bucket": string, "dest_key": string, "etag": string, "last_modified": string }

Examples:
  - Rename (copy then delete): { source_key: "draft.html", dest_key: "index.html" }
  - Duplicate a template: { source_key: "templates/base.html", dest_key: "pages/new-page.html" }`,
        inputSchema: CopyObjectSchema,
        annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
    }, async (params) => {
        try {
            const sourceBucket = resolveBucket(params.source_bucket);
            const destBucket = params.dest_bucket ?? sourceBucket;
            const result = await s3.send(new CopyObjectCommand({
                Bucket: destBucket,
                Key: params.dest_key,
                CopySource: `${sourceBucket}/${params.source_key}`,
            }));
            const output = {
                source_bucket: sourceBucket,
                source_key: params.source_key,
                dest_bucket: destBucket,
                dest_key: params.dest_key,
                etag: (result.CopyObjectResult?.ETag ?? "").replace(/"/g, ""),
                last_modified: result.CopyObjectResult?.LastModified?.toISOString() ?? "",
            };
            const text = [
                "# Copy Successful",
                "",
                `**From**: \`${sourceBucket}/${params.source_key}\``,
                `**To**: \`${destBucket}/${params.dest_key}\``,
                `**ETag**: ${output.etag}`,
            ].join("\n");
            return {
                content: [{ type: "text", text }],
                structuredContent: output,
            };
        }
        catch (error) {
            return {
                content: [{ type: "text", text: handleS3Error(error) }],
                isError: true,
            };
        }
    });
} // end if (config.allowWrite)
// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    const mode = config.allowWrite ? "read-write" : "read-only";
    console.error(`S3 MCP Server running (${mode} mode)`);
    if (config.defaultBucket) {
        console.error(`Default bucket: ${config.defaultBucket}`);
    }
    if (config.endpoint) {
        console.error(`Custom endpoint: ${config.endpoint}`);
    }
    if (config.cdnDomain) {
        console.error(`CDN domain: ${config.cdnDomain}`);
    }
}
main().catch((error) => {
    console.error("Fatal error:", error);
    process.exit(1);
});
//# sourceMappingURL=index.js.map