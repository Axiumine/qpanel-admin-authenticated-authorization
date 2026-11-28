// Stands in for src/main.mts behind `node --import ./src/instrument.mts`, and fails the way its argument says: from a promise
// nobody handles, from a timer, or while it loads. test/unit/processHandlers.test.mts runs it.

// What keeps the process up, as the server does: an error nobody acts on leaves it running until the test gives up.
setInterval(() => undefined, 1000)

const failure = Object.assign(new TypeError('the password Tr0ub4dor stays out of the log and of the event'), {
  code: 'ERR_MADE_UP'
})

if (process.argv[2] === 'rejection') void Promise.reject(failure)
else if (process.argv[2] === 'exception')
  setImmediate(() => {
    throw failure
  })
else throw failure
