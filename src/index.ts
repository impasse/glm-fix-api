/// <reference lib="webworker" />
import { Hono } from 'hono'
import { cors } from 'hono/cors'

type Bindings = {
  GLM_API_KEY?: string
}

const app = new Hono<{ Bindings: Bindings }>()

app.use('*', cors())

const UPSTREAM_BASE = 'https://open.bigmodel.cn/api/coding/paas/v4'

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
  const incomingAuth = c.req.header('authorization') ?? c.req.header('Authorization')
  const apiKey = extractApiKey(incomingAuth, c.env.GLM_API_KEY)
  if (!apiKey) {
    return c.json({ error: { message: 'Missing API key. Provide Authorization: Bearer <key> or set GLM_API_KEY.' } }, 401)
  }

  const reqBody = await c.req.json<any>()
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

  if (wantStream) {
    const { readable, writable } = new TransformStream()
    const writer = writable.getWriter()
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    const reader = upstreamRes.body?.getReader()

    if (!reader) {
      // Fallback if upstream didn't provide a stream despite stream=true
      const text = await upstreamRes.text()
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
            await writer.write(encoder.encode(rewriteSseLine(line)))
          }
        }
        if (buffer.length > 0) {
          await writer.write(encoder.encode(rewriteSseLine(buffer)))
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
  return new Response(JSON.stringify(normalized), {
    status: upstreamRes.status,
    headers: { 'Content-Type': 'application/json' }
  })
})

// Generic pass-through for other OpenAI-compatible endpoints under /v1/*
app.all('/v1/*', async (c) => {
  const incomingAuth = c.req.header('authorization') ?? c.req.header('Authorization')
  const apiKey = extractApiKey(incomingAuth, c.env.GLM_API_KEY)
  if (!apiKey) {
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

  const upstreamRes = await fetch(upstreamUrl, {
    method,
    headers,
    body: body ? body : undefined
  })

  // For non chat/completions, just proxy through as-is
  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    headers: upstreamRes.headers
  })
})

export default app
