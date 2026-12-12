const db = require('./db');

function OrderStore() {
  this.findByCustomer = (customer, callback) => {
    db.collection('orders')
      .find({ customer })
      .toArray((err, rows) => callback(rows));
  };
}

module.exports.OrderStore = OrderStore;
