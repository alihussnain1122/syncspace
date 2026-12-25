// Transactions as defence in depth (architecture §2.4, D2-1, roadmap M2-T13).
//
// Wraps related writes that have NO in-memory side effects, so they commit or
// roll back together: workspace creation, and each lifecycle transition (plus
// its activity entry once M6 adds it). Correctness of deletion never depends on
// this (§2.3): the fence, write stop and conditional updates do that.
//
// `fn(session)` must pass `{ session }` to every operation and may run more than
// once (the driver retries transient transaction errors), so it must not have
// side effects outside MongoDB.
export async function withTransaction(db, fn) {
  const session = db.client.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}
