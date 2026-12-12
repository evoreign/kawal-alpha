// Tests for webhook-signature.yaml (`opengrep scan --test`). Not compiled or run.

function optional(req, res, payments) {
  const signature = req.header('x-signature');
  // ruleid: js-ts.webhook.signature-checked-only-if-present
  if (signature && !payments.verifyWebhook(req.rawBody, signature)) {
    throw new Error('bad signature');
  }
  res.json({ ok: true });
}

function optionalHmac(req, verifySignature) {
  const sig = req.headers['x-hub-signature'];
  // ruleid: js-ts.webhook.signature-checked-only-if-present
  if (sig && !verifySignature(req.body, sig)) {
    throw new Error('bad signature');
  }
}

function required(req, payments) {
  const signature = req.header('x-signature');
  // ok: js-ts.webhook.signature-checked-only-if-present
  if (!signature || !payments.verifyWebhook(req.rawBody, signature)) {
    throw new Error('bad signature');
  }
}

function unrelated(user, ok) {
  // ok: js-ts.webhook.signature-checked-only-if-present
  if (user && !ok.isReady()) {
    return;
  }
}
