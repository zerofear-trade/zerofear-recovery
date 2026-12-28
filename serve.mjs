// Serves the built page (out/) on this computer alone, with the security headers of vercel.json: npm run build, npm start.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url)), port = Number(process.env.PORT) || 3000;
const headers = Object.fromEntries(JSON.parse(await readFile(join(here, 'vercel.json'))).headers[0].headers.map(h => [h.key, h.value]));
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.txt': 'text/plain', '.woff2': 'font/woff2' };

createServer(async (request, response) => {
  try {
    const path = new URL(request.url, 'http://localhost').pathname, file = path === '/' ? '/index.html' : path; // a URL's path never climbs out of its folder
    const data = await readFile(join(here, 'out', file));
    response.writeHead(200, { ...headers, 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }).end(data);
  } catch { response.writeHead(404, headers).end('Not found') }
}).listen(port, '127.0.0.1', () => console.log(`ZeroFear vault recovery: http://localhost:${port}`));
