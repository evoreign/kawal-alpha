// Tests for nosql-injection.yaml (`opengrep scan --test`). Not compiled or run.
app.post('/login', async (req, res) => {
  // ruleid: js-ts.nosql-injection.query-built-from-request-input
  const user = await User.findOne({ name: req.body.name, password: req.body.password });
  res.json({ ok: user !== null });
});

app.get('/search', async (req, res) => {
  // ruleid: js-ts.nosql-injection.query-built-from-request-input
  const items = await Item.find(req.query);
  res.json(items);
});

app.delete('/items', async (req, res) => {
  const filter = { owner: req.body.owner };
  // ruleid: js-ts.nosql-injection.query-built-from-request-input
  await Item.deleteMany(filter);
  res.status(204).end();
});

app.post('/login-safe', async (req, res) => {
  // ok: js-ts.nosql-injection.query-built-from-request-input
  const user = await User.findOne({ name: String(req.body.name) });
  res.json({ ok: user !== null });
});

app.get('/count', async (req, res) => {
  // ok: js-ts.nosql-injection.query-built-from-request-input
  const n = await Item.countDocuments({ page: Number(req.query.page) });
  res.json({ n });
});

app.get('/by-id/:id', async (req, res) => {
  // ok: js-ts.nosql-injection.query-built-from-request-input
  const item = await Item.findOne({ id: req.params.id });
  res.json(item);
});

app.get('/all', async (req, res) => {
  // ok: js-ts.nosql-injection.query-built-from-request-input
  res.json(await Item.find({ archived: false }));
});

app.patch('/reviews', async (req, res) => {
  // ruleid: js-ts.nosql-injection.query-built-from-request-input
  await Review.update({ _id: req.body.id }, { $set: { message: String(req.body.message) } });
  res.end();
});

app.delete('/reviews', async (req, res) => {
  // ruleid: js-ts.nosql-injection.query-built-from-request-input
  await Review.remove({ author: req.body.author });
  res.end();
});

app.post('/digest', (req, res) => {
  // A hash's update takes the data to hash, not a filter.
  // ok: js-ts.nosql-injection.query-built-from-request-input
  res.send(crypto.createHash('sha256').update(req.body.text).digest('hex'));
});

app.patch('/reviews/safe', async (req, res) => {
  // ok: js-ts.nosql-injection.query-built-from-request-input
  await Review.update({ _id: String(req.body.id) }, { $set: { seen: true } });
  res.end();
});

app.get('/sequelize', async (req, res) => {
  // Sequelize filters are { where: ... } and cannot carry operators from a JSON body.
  // ok: js-ts.nosql-injection.query-built-from-request-input
  const row = await Model.findOne({ where: { id: req.body.id } });
  res.json(row);
});
