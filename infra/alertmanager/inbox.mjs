import { createServer } from 'node:http';

// Compose-only sink. Never store request bodies, labels or annotations in logs.
async function receive(req, res) {
  if (req.method !== 'POST' || !['/tickets', '/pages'].includes(req.url)) return res.writeHead(404).end();
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 262144) return res.writeHead(413).end();
      chunks.push(chunk);
    }
    const { status, alerts } = JSON.parse(Buffer.concat(chunks));
    if (!['firing', 'resolved'].includes(status) || !Array.isArray(alerts) || !alerts.length) throw Error();
    const names = [...new Set(alerts.map(alert => alert.labels.alertname))];
    if (!names.every(name => typeof name === 'string' && /^BackendLab[A-Za-z]+$/.test(name))) throw Error();
    console.log(JSON.stringify({ route: req.url, status, names, count: alerts.length }));
    res.writeHead(204).end();
  } catch {
    res.writeHead(400).end();
  }
}

createServer((req, res) => { void receive(req, res); }).listen(8080, '0.0.0.0');
