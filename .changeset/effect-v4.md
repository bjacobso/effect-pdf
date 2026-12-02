---
"effect-pdf": minor
---

Upgrade `effect` peer dependency to `^4.2.0` and migrate all services, schemas, streams, and error handling to Effect v4 idioms (`Context.Service`, `Schema` v4 with `Schema.FiniteFromString` / `Schema.decodeTo` / `Schema.SchemaError`, `Effect.result` / `Result`, `Cause.Done` / `Cause.findErrorOption`, `Stream.unfold` / `Stream.fromEffectRepeat`, and `Scope.Closeable`).
