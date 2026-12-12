// A stand-in for a database client; the fixture is never run.
module.exports = {
  collection: () => ({ find: () => ({ toArray: (done) => done(null, []) }) }),
};
