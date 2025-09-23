# glm-fix-api

A Cloudflare Worker that adds an OpenAI-compatible surface in front of the GLM PaaS API. Responses are normalized so OpenAI SDKs and clients work without any code changes.

## Features
- Normalizes `/v1/chat/completions` JSON responses so they always include `object: "chat.completion"`.
- Rewrites streaming Server-Sent Events into `chat.completion.chunk` payloads and preserves `[DONE]` termination messages.
- Proxies all other `/v1/*` endpoints to GLM while injecting the correct API key.
- Enables CORS for browser usage and exposes `GET /` for health monitoring.

## Prerequisites
- Node.js 18 or newer
- A Cloudflare account with [Wrangler](https://developers.cloudflare.com/workers/wrangler/) configured
- A GLM API key from https://open.bigmodel.cn/

## Local Development
1. Install dependencies:
   ```sh
   npm install
   ```
2. Provide your API key. The Worker first checks the `Authorization: Bearer` header and falls back to the `GLM_API_KEY` binding.
   ```sh
   npx wrangler secret put GLM_API_KEY
   ```
   (For quick experiments you can also set `vars.GLM_API_KEY` in `wrangler.jsonc`, but avoid committing secrets.)
3. Start Wrangler:
   ```sh
   npm run dev
   ```
   The Worker listens on `http://127.0.0.1:8787` by default.

## Usage
Call the Worker exactly like the OpenAI API:

```sh
curl -X POST http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $GLM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "glm-4",
    "messages": [
      {"role": "system", "content": "You are a helpful assistant."},
      {"role": "user", "content": "Hello!"}
    ]
  }'
```

- Omit the `Authorization` header if you configured the `GLM_API_KEY` binding; the Worker will fall back to it.
- Set `"stream": true` in the request body to receive SSE streaming responses that follow the OpenAI event format.

## Deployment
Deploy once your secret binding is available in the target environment:

```sh
npm run deploy
```

## Type Generation
Keep the Worker types synchronized with your Wrangler configuration:

```sh
npm run cf-typegen
```

The generated interface matches the `CloudflareBindings` generic used in `src/index.ts`.

## Helpful Endpoints
- `GET /` → returns `{ "ok": true }` for quick health checks.

The upstream API lives at `https://open.bigmodel.cn/api/coding/paas/v4`. Update `UPSTREAM_BASE` in `src/index.ts` if GLM ships a newer version.
