# streamlab contract tests

Black-box HTTP tests that run against any backend (TS, Python, Go). They never touch the database.

```sh
# start the backend, logging to a file (the password-reset test reads reset_link from it)
cd streamlab/backends/ts
DATABASE_URL=postgresql://streamlab:streamlab@localhost:5433/streamlab npm run dev > api.log 2>&1 &

cd streamlab/contract-tests
STREAMLAB_API=http://localhost:8080 STREAMLAB_API_LOG=/path/to/api.log npm test
```

`STREAMLAB_API` defaults to `http://localhost:8080`. Without `STREAMLAB_API_LOG` the reset test is skipped.
