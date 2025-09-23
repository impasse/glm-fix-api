/// <reference lib="webworker" />
import { Hono } from 'hono'
import { cors } from 'hono/cors'

type Bindings = {
  GLM_API_KEY?: string
}

const app = new Hono<{ Bindings: Bindings }>()

app.use('*', cors())

const UPSTREAM_BASE = 'https://open.bigmodel.cn/api/coding/paas/v4'

function createRequestId(): string {
  const globalCrypto = (globalThis as { crypto?: Crypto }).crypto
  return globalCrypto && typeof globalCrypto.randomUUID === 'function'
    ? globalCrypto.randomUUID()
    : Math.random().toString(16).slice(2)
}

app.get('/', (c) => {
  return c.json({ ok: true })
})

function extractApiKey(authorizationHeader: string | undefined, fallbackKey: string | undefined): string | null {
  if (authorizationHeader && authorizationHeader.startsWith('Bearer ')) {
    const token = authorizationHeader.slice('Bearer '.length).trim()
    if (token) return token
  }
  if (fallbackKey && fallbackKey.trim().length > 0) return fallbackKey.trim()
  return null
}

function normalizeChatCompletionResponse(body: any): any {
  if (body && (body.object === undefined || body.object === null)) {
    body.object = 'chat.completion'
  }
  return body
}

function tryParseJson(text: string): any | null {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function stringifyForLog(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length > 0) {
      const parsed = tryParseJson(trimmed)
      if (parsed !== null) {
        return JSON.stringify(parsed, null, 2)
      }
    }
    return value
  }
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return '[unserializable payload]'
  }
}

function rewriteSseLine(line: string): string {
  // Only rewrite JSON payload lines that start with `data:`
  const prefix = 'data:'
  if (line.startsWith(prefix)) {
    const raw = line.slice(prefix.length).trim()
    if (raw === '' || raw === '[DONE]') {
      return `data: ${raw}\n\n`
    }
    const parsed = tryParseJson(raw)
    if (parsed) {
      if (parsed.object === undefined || parsed.object === null) {
        parsed.object = 'chat.completion.chunk'
      }
      return `data: ${JSON.stringify(parsed)}\n\n`
    }
  }
  return line
}

app.post('/v1/chat/completions', async (c) => {
  const timestamp = new Date().toISOString()
  const requestId = createRequestId()
  const requestUrl = new URL(c.req.url)
  const incomingDetails = `${c.req.method} ${requestUrl.pathname}${requestUrl.search}`

  const incomingAuth = c.req.header('authorization') ?? c.req.header('Authorization')
  const apiKey = extractApiKey(incomingAuth, c.env.GLM_API_KEY)
  if (!apiKey) {
    console.warn(`[${timestamp}] [${requestId}] Missing API key for ${incomingDetails}`)
    return c.json({ error: { message: 'Missing API key. Provide Authorization: Bearer <key> or set GLM_API_KEY.' } }, 401)
  }

  const reqBody = await c.req.json<any>()
  console.log(
    `[${timestamp}] [${requestId}] Incoming request ${incomingDetails} model=${reqBody?.model ?? 'unknown'} stream=${Boolean(reqBody?.stream)}`
  )
  console.log(
    `[${timestamp}] [${requestId}] Request body: \n${stringifyForLog(reqBody)}`
  )
  const upstreamUrl = `${UPSTREAM_BASE}/chat/completions`
  const wantStream = Boolean(reqBody?.stream)

  const upstreamRes = await fetch(upstreamUrl, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(reqBody)
  })

  console.log(
    `[${new Date().toISOString()}] [${requestId}] Upstream response ${upstreamRes.status} ${upstreamRes.statusText ?? ''} for ${incomingDetails}`.trim()
  )

  if (wantStream) {
    const { readable, writable } = new TransformStream()
    const writer = writable.getWriter()
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    const reader = upstreamRes.body?.getReader()

    if (!reader) {
      // Fallback if upstream didn't provide a stream despite stream=true
      const text = await upstreamRes.text()
      console.log(
        `[${new Date().toISOString()}] [${requestId}] Response body (non-stream fallback): \n${stringifyForLog(text)}`
      )
      return new Response(text, {
        status: upstreamRes.status,
        headers: { 'Content-Type': upstreamRes.headers.get('Content-Type') ?? 'text/plain' }
      })
    }

    (async () => {
      let buffer = ''
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          // Split on newlines to process SSE lines incrementally
          let idx: number
          while ((idx = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, idx + 1)
            buffer = buffer.slice(idx + 1)
            const rewritten = rewriteSseLine(line)
            const chunkLog = rewritten.trimEnd()
            if (chunkLog.length > 0) {
              console.log(
                `[${new Date().toISOString()}] [${requestId}] Response chunk: ${chunkLog}`
              )
            }
            await writer.write(encoder.encode(rewritten))
          }
        }
        if (buffer.length > 0) {
          const rewritten = rewriteSseLine(buffer)
          const chunkLog = rewritten.trimEnd()
          if (chunkLog.length > 0) {
            console.log(
              `[${new Date().toISOString()}] [${requestId}] Response chunk: ${chunkLog}`
            )
          }
          await writer.write(encoder.encode(rewritten))
        }
      } catch (err) {
        // Best-effort close on errors
      } finally {
        await writer.close()
      }
    })()

    const headers = new Headers(upstreamRes.headers)
    headers.set('Content-Type', 'text/event-stream; charset=utf-8')
    headers.set('Cache-Control', 'no-cache')
    headers.set('Connection', 'keep-alive')
    return new Response(readable, { status: upstreamRes.status, headers })
  }

  // Non-streaming: normalize JSON body
  const json = await upstreamRes.json()
  const normalized = normalizeChatCompletionResponse(json)
  console.log(
    `[${new Date().toISOString()}] [${requestId}] Response body: \n${stringifyForLog(normalized)}`
  )
  return new Response(JSON.stringify(normalized), {
    status: upstreamRes.status,
    headers: { 'Content-Type': 'application/json' }
  })
})

// Generic pass-through for other OpenAI-compatible endpoints under /v1/*
app.all('/v1/*', async (c) => {
  const timestamp = new Date().toISOString()
  const requestId = createRequestId()
  const requestUrl = new URL(c.req.url)
  const requestSummary = `${c.req.method} ${requestUrl.pathname}${requestUrl.search}`

  const incomingAuth = c.req.header('authorization') ?? c.req.header('Authorization')
  const apiKey = extractApiKey(incomingAuth, c.env.GLM_API_KEY)
  if (!apiKey) {
    console.warn(`[${timestamp}] [${requestId}] Missing API key for ${requestSummary}`)
    return c.json({ error: { message: 'Missing API key. Provide Authorization: Bearer <key> or set GLM_API_KEY.' } }, 401)
  }

  const pathAfterV1 = c.req.path.replace(/^\/v1\/?/, '')
  const upstreamUrl = `${UPSTREAM_BASE}/${pathAfterV1}`

  const method = c.req.method
  const headers = new Headers(c.req.header())
  headers.set('Authorization', `Bearer ${apiKey}`)

  // Do not forward body for GET/HEAD
  const shouldHaveBody = !(method === 'GET' || method === 'HEAD')
  const body = shouldHaveBody ? await c.req.arrayBuffer() : undefined
  console.log(
    `[${timestamp}] [${requestId}] Forwarding ${requestSummary} to ${upstreamUrl} body=${shouldHaveBody} size=${body?.byteLength ?? 0}`
  )
  if (body && body.byteLength > 0) {
    const decodedBody = new TextDecoder().decode(body)
    const parsedBody = tryParseJson(decodedBody)
    const bodyForLog = parsedBody !== null ? stringifyForLog(parsedBody) : stringifyForLog(decodedBody)
    console.log(
      `[${timestamp}] [${requestId}] Request body: \n${bodyForLog}`
    )
  }

  const upstreamRes = await fetch(upstreamUrl, {
    method,
    headers,
    body: body ? body : undefined
  })

  console.log(
    `[${new Date().toISOString()}] [${requestId}] Upstream response ${upstreamRes.status} ${upstreamRes.statusText ?? ''} for ${requestSummary}`.trim()
  )

  try {
    const cloned = upstreamRes.clone()
    const responseText = await cloned.text()
    console.log(
      `[${new Date().toISOString()}] [${requestId}] Response body: \n${stringifyForLog(responseText)}`
    )
  } catch (err) {
    console.warn(`[${new Date().toISOString()}] [${requestId}] Failed to log response body: ${String(err)}`)
  }

  // For non chat/completions, just proxy through as-is
  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    headers: upstreamRes.headers
  })
})

export default app
