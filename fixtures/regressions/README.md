# Human-Promoted Regression Fixtures

Every time a human engineer corrects a loop-opened PR or catches a new edge case, run:

```sh
npm run eval:promote -- --html <snapshot.html> --name <slug>
```

This snapshots the HTML and verified expected JSON into this directory so future parser repairs are permanently tested against it.
