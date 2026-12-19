# Instructions for agents working in this repository

- Land on the integration branch only with `npm run land` (`tools/land.mjs`). Never run `git push origin HEAD:main` by hand and never chain a push after a test command: `land` runs the receipt (type check, boundary check, public gate, the unit and integration tests the change selects) and pushes only when every step passed. Details: `docs/architecture/testing.md`.
