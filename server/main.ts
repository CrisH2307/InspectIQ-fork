import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import express from 'express'
import { api } from './api.ts'

const dev = process.argv.includes('--dev')
// There is no sign-in, so other devices can connect only when the manager asks for it.
const lan = process.argv.includes('--lan')
const port = Number(process.env.PORT ?? 5180)

const app = express()
app.disable('x-powered-by')
app.use('/api', api)

const server = createServer(app)
if (dev) {
  const { createServer: createVite } = await import('vite')
  const vite = await createVite({ server: { middlewareMode: true, hmr: { server }, fs: { deny: ['.env', '.env.*', '**/var/**', '**/.git/**'] } } })
  app.use(vite.middlewares)
} else {
  app.use(express.static('dist'))
}

server.listen(port, lan ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`Desktop: http://localhost:${port}`)
  if (!lan) return
  for (const address of Object.values(networkInterfaces()).flat()) {
    if (address?.family === 'IPv4' && !address.internal) console.log(`Phone on the same Wi-Fi: http://${address.address}:${port}`)
  }
})
