// services/schoolSignup/queue.js
//
// Sign-ups are counted, and schools made, under a database lock. A request
// waiting for that lock would hold one of the few database connections every
// school shares, so a burst of strangers could keep staff waiting. Here they
// wait in memory instead: this server never uses more than one connection for
// each kind of work. The database lock still covers several servers.

/** A line to stand in: runs what it is given one at a time, in order. */
function queue() {
  let last = Promise.resolve();
  return (fn) => {
    const mine = last.then(fn);
    last = mine.then(() => {}, () => {});
    return mine;
  };
}

module.exports = { queue };
