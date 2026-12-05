import { readPrivateFile, writePrivateFile } from "../../../ens/src/private-file";
import { storePath } from "./store";
import { existsSync } from "node:fs";
import type { z } from "zod/v4";

const shared = globalThis as unknown as { __overnightJournalQueues?: Map<string | object, Promise<unknown>> };
const queues = (shared.__overnightJournalQueues ??= new Map());
export function exclusive<T>(key: string | object, operation: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.then(operation, operation);
  queues.set(key, next);
  void next
    .finally(() => {
      if (queues.get(key) === next) queues.delete(key);
    })
    .catch(() => undefined);
  return next;
}
// One writer process owns a journal. Each durable update commits a complete validated snapshot.
export function journal<T>(file: string | undefined, schema: z.ZodType<T>, initial: () => T) {
  const loc = file ? storePath(file) : undefined;
  let memory = initial();
  function read(): T {
    if (!loc) return structuredClone(memory);
    if (!existsSync(loc.path)) return initial();
    return schema.parse(JSON.parse(readPrivateFile(loc.path)));
  }
  return {
    key: loc?.identity ?? {},
    read,
    update(fn: (draft: T) => void) {
      const draft = read();
      fn(draft);
      const value = schema.parse(draft);
      if (loc) writePrivateFile(loc.path, JSON.stringify(value));
      else memory = value;
    },
  };
}
