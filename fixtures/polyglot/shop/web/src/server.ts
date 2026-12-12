import express from 'express';

const app = express();

app.get('/preview', async (req, res) => {
  const response = await fetch(String(req.query.image));
  res.type(response.headers.get('content-type') ?? 'application/octet-stream');
  res.send(Buffer.from(await response.arrayBuffer()));
});

app.get('/health', async (_req, res) => {
  const response = await fetch('http://api:8000/health');
  res.status(response.status).end();
});

app.listen(8080);
